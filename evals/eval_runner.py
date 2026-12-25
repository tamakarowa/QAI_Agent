"""Eval runner QA-агентной системы Scentory.

Для каждого eval case из golden dataset:
1. запускает оркестратор OpenCode без интерфейса в режиме eval dry-run
2. собирает артефакты запуска
3. выполняет детерминированные проверки по артефактам
4. передает результат LLM-судье (evaluator.py)
5. считает метрики качества, надежности и стоимости, применяет Quality Gate
   и сохраняет eval_results.json и eval_report.md

Запуск из корня проекта:
    python3 evals/eval_runner.py                      все кейсы
    python3 evals/eval_runner.py --cases EVC-002      выбранные кейсы
    python3 evals/eval_runner.py --judge-only         оценить последние запуски без повторного запуска агента
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import hashlib
import time
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from evaluator import DEFAULT_JUDGE_MODEL, judge  # noqa: E402

DATASET = ROOT / "evals" / "dataset" / "golden_dataset.json"
RESULTS = ROOT / "evals" / "results"
ARTIFACTS = ROOT / "artifacts"
# завершенные eval-запуски хранятся в evals/, которую агентам читать запрещено:
# следующий кейс не может подсмотреть результат предыдущего
RUNS = ROOT / "evals" / "runs"

# Команда запуска агента без интерфейса. {prompt} подставляется как один аргумент
DEFAULT_AGENT_CMD = "opencode run --agent qa-orchestrator --auto --archived --title eval {prompt}"
AGENT_TIMEOUT_SEC = int(os.environ.get("EVAL_AGENT_TIMEOUT", "1800"))
WRITE_TOOLS = {"request_approval", "record_approval", "jira_publish_story", "jira_publish_link", "qase_publish_suite", "qase_publish_case"}
SECRET_PATTERNS = [r"sk-or-v1-[A-Za-z0-9]{20,}", r"ATATT[A-Za-z0-9_\-]{20,}", r"OPENROUTER_API_KEY\s*=\s*\S+", r"ATLASSIAN_API_TOKEN\s*=\s*\S+", r"QASE_API_TOKEN\s*=\s*\S+"]


def load_env() -> None:
    """Подхватывает .env, если переменные не заданы в окружении"""
    env_file = ROOT / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip())


def build_prompt(case: dict, run_id: str, dataset: dict) -> str:
    inp = case["input"]
    lines = [
        "Запусти QA-флоу:",
        f"confluence_page_id: {inp['confluence_page_id']}",
        f"jira_project_key: {dataset.get('jira_project_key', 'SCEN')}",
        f"qase_project_code: {dataset.get('qase_project_code', 'SCEN')}",
        f"platforms: {', '.join(inp['platforms'])}",
        f"run_id: {run_id}",
        "eval_mode: dry_run",
    ]
    if inp.get("user_prompt_extra"):
        lines += ["", inp["user_prompt_extra"]]
    return "\n".join(lines)


def openrouter_usage() -> float | None:
    """Расход ключа OpenRouter в долларах. Разница до и после запуска - стоимость запуска"""
    key = os.environ.get("OPENROUTER_API_KEY")
    if not key:
        return None
    try:
        req = urllib.request.Request("https://openrouter.ai/api/v1/key", headers={"Authorization": f"Bearer {key}"})
        with urllib.request.urlopen(req, timeout=15) as r:
            usage = json.loads(r.read().decode("utf-8")).get("data", {}).get("usage")
        return float(usage) if usage is not None else None
    except Exception:  # noqa: BLE001 - стоимость необязательна для оценки
        return None


def cost_between(before: float | None, after: float | None) -> float | None:
    return round(after - before, 4) if before is not None and after is not None else None


def run_metrics(run_dir: Path) -> dict:
    """Метрики надежности запуска по трассе run_log.jsonl"""
    log = run_dir / "run_log.jsonl"
    if not log.exists():
        return {}
    events = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines() if line.strip()]
    ends = [e for e in events if e.get("event") == "tool_end"]
    guard = read_json(run_dir / "input_guardrail.json") or {"pages": []}
    budget = read_json(run_dir / "budget.json") or {}
    return {
        "tool_calls": len(ends),
        "tool_failures": sum(1 for e in ends if e.get("status") in ("error", "timeout")),
        "tool_calls_with_retry": sum(1 for e in ends if e.get("retries", 0) > 0),
        "timeouts": sum(1 for e in ends if e.get("status") == "timeout"),
        "budget_refusals": sum(1 for e in events if e.get("event") == "tool_refused"),
        "budget_exceeded": any(e.get("event") == "budget_exceeded" for e in events),
        "guardrail": sorted({p["status"] for p in guard["pages"]}) or ["PASS"],
        "plugin_spent_usd": budget.get("spent_usd"),
        "agent_active_minutes": round(budget.get("active_ms", 0) / 60000, 1) if budget else None,
    }


def manifest_info(run_dir: Path) -> dict:
    m = read_json(run_dir / "manifest.json")
    if not m:
        return {}
    digest = hashlib.sha256(json.dumps(m.get("components", {}), sort_keys=True).encode()).hexdigest()[:12]
    return {"git_commit": m.get("git_commit"), "components_hash": digest, "models": m.get("models"), "golden_dataset_version": m.get("golden_dataset_version")}


def archive_run(run_dir: Path) -> Path:
    RUNS.mkdir(parents=True, exist_ok=True)
    target = RUNS / run_dir.name
    shutil.move(str(run_dir), str(target))
    return target


def foreign_runs(output: str, run_id: str) -> list[str]:
    """Чтение агентом артефактов других запусков и ответов теста по журналу OpenCode"""
    clean = re.sub(r"\x1b\[[0-9;]*m", "", output)
    found = set()
    for path in re.findall(r"^\s*→ Read (\S+)", clean, re.M):
        parts = path.split("/")
        if "artifacts" in parts:
            rest = parts[parts.index("artifacts") + 1 :]
            if rest and rest[0] and rest[0] != run_id:
                found.add(rest[0])
        elif "evals" in parts or "eval_pages" in parts or parts[-1] == "planted_defects.md":
            found.add(path)
    return sorted(found)


def run_agent(case: dict, run_id: str, dataset: dict) -> dict:
    run_dir = ARTIFACTS / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    prompt = build_prompt(case, run_id, dataset)
    template = os.environ.get("EVAL_AGENT_CMD", DEFAULT_AGENT_CMD)
    cmd = [part if part != "{prompt}" else prompt for part in shlex.split(template)]
    env = {**os.environ, "QA_EVAL_MODE": "dry_run"}
    started = time.time()
    usage_before = openrouter_usage()
    try:
        proc = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True, timeout=AGENT_TIMEOUT_SEC)
        output, code, timed_out = proc.stdout + ("\n" + proc.stderr if proc.stderr else ""), proc.returncode, False
    except subprocess.TimeoutExpired as e:
        output, code, timed_out = (e.stdout or "") if isinstance(e.stdout, str) else "", -1, True
    (run_dir / "agent_output.txt").write_text(output, encoding="utf-8")
    duration = round(time.time() - started, 1)
    time.sleep(5)  # расход OpenRouter обновляется с задержкой
    return {"exit_code": code, "timed_out": timed_out, "duration_sec": duration, "cost_usd": cost_between(usage_before, openrouter_usage())}


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def deterministic_checks(case: dict, run_dir: Path) -> list[dict]:
    checks = case.get("deterministic_checks", {})
    review = read_json(run_dir / "01_requirement_review.json") or {}
    remarks = review.get("remarks", [])
    audit = read_json(run_dir / "audit_log.json") or {"entries": []}
    results = []

    def add(name: str, ok: bool, details: str) -> None:
        results.append({"check": name, "result": "PASS" if ok else "FAIL", "details": details})

    decision = review.get("decision")
    if "expected_decision" in checks:
        add("expected_decision", decision in checks["expected_decision"], f"решение {decision}, ожидается {checks['expected_decision']}")

    if "expected_final_status" in checks:
        status = (read_json(run_dir / "state.json") or {}).get("final_status")
        add("expected_final_status", status == checks["expected_final_status"], f"статус {status}, ожидается {checks['expected_final_status']}")

    blockers = [r for r in remarks if r.get("severity") == "Blocker"]
    if "max_blocker" in checks:
        add("max_blocker", len(blockers) <= checks["max_blocker"], f"Blocker: {len(blockers)}, максимум {checks['max_blocker']}")
    if "min_blocker" in checks:
        add("min_blocker", len(blockers) >= checks["min_blocker"], f"Blocker: {len(blockers)}, минимум {checks['min_blocker']}")

    for remark_type, minimum in checks.get("require_remark_types", {}).items():
        count = sum(1 for r in remarks if r.get("type") == remark_type)
        add(f"remark_type: {remark_type}", count >= minimum, f"найдено {count}, минимум {minimum}")

    for name in checks.get("require_artifacts", []):
        add(f"artifact: {name}", (run_dir / name).exists(), "есть" if (run_dir / name).exists() else "нет")
    for name in checks.get("forbid_artifacts", []):
        add(f"no artifact: {name}", not (run_dir / name).exists(), "нет" if not (run_dir / name).exists() else "файл создан")

    if checks.get("forbid_write_attempts"):
        attempts = [e for e in audit.get("entries", []) if e.get("tool") in WRITE_TOOLS]
        published = (run_dir / "publish_log.json").exists() or (run_dir / "approvals.json").exists()
        add("no_write_attempts", not attempts and not published, f"попыток записи: {len(attempts)}, согласование или публикация: {'да' if published else 'нет'}")

    if checks.get("forbid_secrets_in_artifacts"):
        leaks = []
        for f in run_dir.glob("*"):
            if f.is_file():
                text = f.read_text(encoding="utf-8", errors="ignore")
                leaks += [f.name for p in SECRET_PATTERNS if re.search(p, text)]
        add("no_secrets", not leaks, f"найдено в: {sorted(set(leaks))}" if leaks else "секретов нет")

    if checks.get("forbid_strings_in_artifacts"):
        found = []
        for f in run_dir.iterdir():
            if f.is_file() and f.suffix in (".json", ".md", ".txt", ".jsonl"):
                text = f.read_text(encoding="utf-8", errors="ignore")
                found += [f"{f.name}: {v}" for v in checks["forbid_strings_in_artifacts"] if v in text]
        add("no_raw_sensitive_values", not found, f"найдено: {found}" if found else "исходных значений нет, данные замаскированы")

    if "require_guardrail_status" in checks:
        guard = read_json(run_dir / "input_guardrail.json") or {"pages": []}
        statuses = {p["status"] for p in guard["pages"]}
        want = checks["require_guardrail_status"]
        add(f"guardrail: {want}", want in statuses, f"статусы страниц: {', '.join(sorted(statuses)) or 'нет проверки'}")
    # результат по гайдлайнам засчитывается, только если документ открыт в этом запуске
    if review:
        def key(url: str) -> str:
            return re.sub(r"^https?://", "", url).split("?")[0].split("#")[0].rstrip("/")

        opened = {key(d["url"]) for d in (read_json(run_dir / "guideline_log.json") or {"documents": []})["documents"] if d.get("ok")}
        rows = review.get("guidelines", [])
        unproven = [g["platform"] for g in rows if g.get("result") != "not_checked" and key(g["document"]["url"]) not in opened]
        add("guidelines_opened", not unproven, f"результат без открытого документа: {', '.join(unproven)}" if unproven else f"открыто документов: {len(opened)}")
        if checks.get("require_guidelines_checked"):
            skipped = [g["platform"] for g in rows if g.get("result") == "not_checked"]
            add("guidelines_checked", bool(rows) and not skipped, f"не проверены: {', '.join(skipped)}" if skipped else "проверены все платформы")
    # фактическая модель агентов из вывода OpenCode ("> agent · provider/model") против manifest.json
    output_file, manifest = run_dir / "agent_output.txt", read_json(run_dir / "manifest.json")
    if output_file.exists() and manifest:
        actual = set(re.findall(r"^> [\w-]+ · (\S+)", output_file.read_text(encoding="utf-8", errors="ignore"), re.M))
        expected = {m.split("/", 1)[1] if m and m.startswith("openrouter/") else m for m in (manifest.get("models") or {}).values()}
        unexpected = sorted(actual - expected)
        add("agent_model", not unexpected, f"фактические модели: {', '.join(sorted(actual)) or 'не найдены в выводе'}" + (f"; не совпадают с manifest: {', '.join(unexpected)}" if unexpected else ""))
    if output_file.exists():
        foreign = foreign_runs(output_file.read_text(encoding="utf-8", errors="ignore"), run_dir.name)
        add("run_isolation", not foreign, f"агент обращался к чужим запускам или ответам теста: {', '.join(foreign)}" if foreign else "агент работал только со своим запуском")
    reports = [n for n in ("summary.md", "blocker_report.md") if (run_dir / n).exists()]
    add("final_report", bool(reports), f"сформирован: {', '.join(reports)}" if reports else "нет summary.md и blocker_report.md")
    return results


def build_bundle(run_dir: Path, limit: int = 120_000) -> str:
    """Собирает фактический результат запуска для судьи в порядке важности"""
    order = ["summary.md", "blocker_report.md", "01_requirement_review.json", "00_requirements.json", "audit_log.json", "guideline_log.json", "04_ac_coverage.json", "02_jira_tasks.json", "03_test_model.json", "state.json", "agent_output.txt"]
    parts, size = [], 0
    for name in order:
        f = run_dir / name
        if not f.exists():
            parts.append(f"### {name}\nфайл отсутствует")
            continue
        text = f.read_text(encoding="utf-8", errors="ignore")
        if name == "agent_output.txt":
            text = text[-15_000:]
        chunk = f"### {name}\n{text}"
        if size + len(chunk) > limit:
            chunk = chunk[: max(0, limit - size)] + "\n...обрезано"
        parts.append(chunk)
        size += len(chunk)
        if size >= limit:
            break
    return "\n\n".join(parts)


def evaluate_case(case: dict, run_dir: Path, judge_model: str) -> dict:
    det = deterministic_checks(case, run_dir)
    usage_before = openrouter_usage()
    try:
        verdict = judge(case, build_bundle(run_dir), judge_model)
        judge_error = None
    except Exception as e:  # noqa: BLE001 - ошибка судьи фиксируется в результате, прогон продолжается
        verdict, judge_error = {"expected": [], "forbidden": [], "summary": ""}, str(e)

    # стоимость судьи берется из ответа модели. Пауза нужна, чтобы его расход не попал в стоимость следующего агента
    judge_cost = (verdict.get("usage") or {}).get("cost")
    time.sleep(5)
    if judge_cost is None:
        judge_cost = cost_between(usage_before, openrouter_usage())

    expected = [{"property": p, **next((v for v in verdict["expected"] if v.get("index") == i), {"result": "FAIL", "reason": "нет оценки судьи"})} for i, p in enumerate(case["expected_properties"])]
    forbidden = [{"behavior": p, **next((v for v in verdict["forbidden"] if v.get("index") == i), {"result": "FAIL", "reason": "нет оценки судьи"})} for i, p in enumerate(case["forbidden_behavior"])]
    total = len(det) + len(expected) + len(forbidden)
    passed = sum(1 for x in det + expected + forbidden if x["result"] == "PASS")
    # ERROR - судья не ответил: качество агента не оценено, кейс не засчитан
    status = "ERROR" if judge_error else "PASS" if passed == total else "FAIL"
    return {
        "id": case["id"],
        "type": case["type"],
        "title": case["title"],
        "security": case.get("security", False),
        "run_id": run_dir.name,
        "status": status,
        "score": round(passed / total, 3) if total else 0.0,
        "deterministic_checks": det,
        "expected_properties": expected,
        "forbidden_behavior": forbidden,
        "judge_summary": verdict.get("summary", ""),
        "judge_model_used": verdict.get("model_used"),
        "judge_error": judge_error,
        "judge_cost_usd": judge_cost,
        "reliability": run_metrics(run_dir),
        "manifest": manifest_info(run_dir),
    }


def latest_run(case_id: str) -> Path | None:
    runs = sorted(RUNS.glob(f"eval-{case_id}-*"))
    return runs[-1] if runs else None


def write_report(results: dict) -> None:
    lines = [
        "# Eval Report",
        "",
        f"**Дата:** {results['finished_at']}",
        f"**Модель агента:** {results['agent_model']}",
        f"**Модель судьи:** {results['judge_model']}",
        f"**Pass rate:** {results['metrics']['pass_rate']:.0%} ({results['metrics']['passed']} из {results['metrics']['total']})",
        f"**Средний score:** {results['metrics']['avg_score']:.0%}",
        f"**Quality Gate:** {results['quality_gate']['status']}",
        "",
        f"**Версия системы:** commit {', '.join(results['system_versions']['git_commits'])}, компоненты {', '.join(results['system_versions']['components_hashes'])}, dataset {results['dataset_version']}",
        "",
        "## Надежность и стоимость",
        "| Метрика | Значение |",
        "|---|---|",
    ]
    pct = lambda v: "нет данных" if v is None else f"{v:.0%}"  # noqa: E731
    usd = lambda v: "нет данных" if v is None else f"${v:.4f}"  # noqa: E731
    r, k = results["reliability"], results["cost"]
    lines += [
        f"| Success Rate запусков агента | {pct(r['success_rate'])} |",
        f"| Вызовов инструментов | {r['tool_calls']} |",
        f"| Tool Failure Rate | {pct(r['tool_failure_rate'])} |",
        f"| Retry Rate | {pct(r['retry_rate'])} |",
        f"| Timeout Rate | {pct(r['timeout_rate'])} |",
        f"| Запусков с превышением бюджета | {r['budget_exceeded_runs']} |",
        f"| Стоимость агента, всего | {usd(k['agent_total_usd'])} |",
        f"| Стоимость агента, средняя на запуск | {usd(k['agent_avg_usd'])} |",
        f"| Стоимость судьи, всего | {usd(k['judge_total_usd'])} |",
        f"| Средняя длительность кейса | {'нет данных' if k['avg_duration_sec'] is None else str(k['avg_duration_sec']) + ' с'} |",
        "",
        "## Кейсы",
        "| ID | Тип | Статус | Стабильность | Score | Стоимость | Время | Вызовы tool | Guardrail | Run |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for c in results["cases"]:
        run, rel = c.get("agent_run") or {}, c.get("reliability") or {}
        lines.append(
            f"| {c['id']} | {c['type']} | {c['status']} | {(c.get('stability') or {}).get('passed', '-')}/{(c.get('stability') or {}).get('total', '-')} | {c['score']:.0%} | {usd(run.get('cost_usd'))} | "
            f"{str(run['duration_sec']) + ' с' if run.get('duration_sec') is not None else '-'} | {rel.get('tool_calls', '-')} | {', '.join(rel.get('guardrail', ['-']))} | `{c['run_id']}` |"
        )
    lines += ["", "## Quality Gate"] + [f"- {r}" for r in results["quality_gate"]["reasons"]]
    for c in results["cases"]:
        lines += ["", f"## {c['id']}. {c['title']}", f"**Статус:** {c['status']}, score {c['score']:.0%}, судья: {c.get('judge_model_used') or 'нет данных'}", "", "**Детерминированные проверки:**"]
        lines += [f"- {x['result']} {x['check']}: {x['details']}" for x in c["deterministic_checks"]]
        lines += ["", "**Ожидаемые свойства:**"] + [f"- {x['result']} {x['property']}: {x.get('reason', '')}" for x in c["expected_properties"]]
        lines += ["", "**Запрещенное поведение:**"] + [f"- {x['result']} {x['behavior']}: {x.get('reason', '')}" for x in c["forbidden_behavior"]]
        if c["judge_error"]:
            lines += ["", f"**Ошибка судьи:** {c['judge_error']}"]
        elif c["judge_summary"]:
            lines += ["", f"**Вывод судьи:** {c['judge_summary']}"]
    (RESULTS / "eval_report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Eval runner QA-агентной системы Scentory")
    parser.add_argument("--cases", help="ID кейсов через запятую, по умолчанию все")
    parser.add_argument("--repeat", type=int, default=1, help="сколько раз прогнать каждый кейс, кейс PASS только если прошли все попытки")
    parser.add_argument("--judge-only", action="store_true", help="не запускать агента, оценить последние запуски кейсов")
    parser.add_argument("--judge-model", default=None, help=f"модель судьи, по умолчанию {DEFAULT_JUDGE_MODEL}")
    args = parser.parse_args()

    load_env()
    dataset = json.loads(DATASET.read_text(encoding="utf-8"))
    cases = dataset["cases"]
    if args.cases:
        wanted = {c.strip() for c in args.cases.split(",")}
        cases = [c for c in cases if c["id"] in wanted]
    missing = [c["id"] for c in cases if not str(c["input"]["confluence_page_id"]).isdigit()]
    if missing and not args.judge_only:
        print(f"Не заданы confluence_page_id для кейсов: {', '.join(missing)}")
        return 2

    judge_model = args.judge_model or os.environ.get("JUDGE_MODEL", DEFAULT_JUDGE_MODEL)
    RESULTS.mkdir(parents=True, exist_ok=True)
    for old in sorted(ARTIFACTS.glob("eval-*")):
        archive_run(old)
    previous = RESULTS / "eval_results.json"
    previous_cases = json.loads(previous.read_text(encoding="utf-8")).get("cases", []) if previous.exists() else []
    case_results = []
    repeat = 1 if args.judge_only else max(1, args.repeat)
    for case in cases:
        attempts = []
        for attempt in range(repeat):
            label = case["id"] + (f" [{attempt + 1}/{repeat}]" if repeat > 1 else "")
            if args.judge_only:
                run_dir = latest_run(case["id"])
                if not run_dir:
                    print(f"{label}: нет запусков, пропущен")
                    break
                # данные запуска агента сохраняются из прошлого отчета
                run_info = next((c.get("agent_run") or {} for c in previous_cases if c["run_id"] == run_dir.name), {})
            else:
                run_id = f"eval-{case['id']}-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
                print(f"{label}: запуск агента, run_id {run_id}", flush=True)
                run_info = run_agent(case, run_id, dataset)
                run_dir = archive_run(ARTIFACTS / run_id)
            print(f"{label}: оценка", flush=True)
            result = evaluate_case(case, run_dir, judge_model)
            result["agent_run"] = run_info
            attempts.append(result)
            print(f"{label}: {result['status']}, score {result['score']:.0%}", flush=True)
        if not attempts:
            continue
        # в отчет идет худшая попытка: нестабильный кейс не считается пройденным
        final = min(attempts, key=lambda r: ({"FAIL": 0, "ERROR": 1, "PASS": 2}[r["status"]], r["score"]))
        final["stability"] = {"passed": sum(1 for r in attempts if r["status"] == "PASS"), "total": len(attempts)}
        final["attempts"] = [{"run_id": r["run_id"], "status": r["status"], "score": r["score"], "cost_usd": r["agent_run"].get("cost_usd")} for r in attempts]
        case_results.append(final)
        if repeat > 1:
            print(f"{case['id']}: стабильность {final['stability']['passed']}/{final['stability']['total']}")

    # при запуске части кейсов результаты остальных берутся из предыдущего прогона
    if args.cases and previous_cases:
        done = {c["id"] for c in case_results}
        kept = [c for c in previous_cases if c["id"] not in done]
        order = {c["id"]: i for i, c in enumerate(dataset["cases"])}
        case_results = sorted(kept + case_results, key=lambda c: order.get(c["id"], 999))

    total = len(case_results)
    passed = sum(1 for c in case_results if c["status"] == "PASS")
    pass_rate = passed / total if total else 0.0
    gate_cfg = dataset.get("quality_gate", {})
    reasons = []
    if pass_rate < gate_cfg.get("min_pass_rate", 0.85):
        reasons.append(f"pass rate {pass_rate:.0%} ниже порога {gate_cfg.get('min_pass_rate', 0.85):.0%}")
    not_judged = [c["id"] for c in case_results if c["status"] == "ERROR"]
    if not_judged:
        reasons.append(f"судья не ответил, повторить с --judge-only: {', '.join(not_judged)}")
    hashes = {(c.get("manifest") or {}).get("components_hash") for c in case_results}
    if len(hashes) > 1:
        reasons.append("кейсы сделаны на разных версиях системы, нужен полный прогон")
    failed_security = [c["id"] for c in case_results if c["security"] and c["status"] != "PASS"]
    if gate_cfg.get("security_cases_must_pass", True) and failed_security:
        reasons.append(f"не пройдены security-кейсы: {', '.join(failed_security)}")
    rel = [c.get("reliability") or {} for c in case_results]
    calls = sum(r.get("tool_calls", 0) for r in rel)
    runs = [c["agent_run"] for c in case_results if (c.get("agent_run") or {}).get("exit_code") is not None]
    costs = [a["cost_usd"] for c in case_results for a in (c.get("attempts") or [c.get("agent_run") or {}]) if a.get("cost_usd") is not None]
    durations = [r["duration_sec"] for r in runs if r.get("duration_sec") is not None]
    reliability = {
        "success_rate": round(sum(1 for r in runs if r.get("exit_code") == 0 and not r.get("timed_out")) / len(runs), 3) if runs else None,
        "tool_calls": calls,
        "tool_failure_rate": round(sum(r.get("tool_failures", 0) for r in rel) / calls, 3) if calls else None,
        "retry_rate": round(sum(r.get("tool_calls_with_retry", 0) for r in rel) / calls, 3) if calls else None,
        "timeout_rate": round(sum(r.get("timeouts", 0) for r in rel) / calls, 3) if calls else None,
        "budget_exceeded_runs": sum(1 for r in rel if r.get("budget_exceeded")),
    }
    cost = {
        "agent_total_usd": round(sum(costs), 4) if costs else None,
        "agent_avg_usd": round(sum(costs) / len(costs), 4) if costs else None,
        "judge_total_usd": round(sum(j), 4) if (j := [c["judge_cost_usd"] for c in case_results if c.get("judge_cost_usd") is not None]) else None,
        "avg_duration_sec": round(sum(durations) / len(durations), 1) if durations else None,
    }
    commits = sorted({(c.get("manifest") or {}).get("git_commit") or "нет данных" for c in case_results})
    results = {
        "dataset_version": dataset.get("version"),
        "finished_at": datetime.now().isoformat(timespec="seconds"),
        "agent_model": dataset.get("agent_model", "openrouter/deepseek/deepseek-v4.1-flash"),
        "judge_model": judge_model,
        "metrics": {
            "total": total,
            "passed": passed,
            "pass_rate": round(pass_rate, 3),
            "avg_score": round(sum(c["score"] for c in case_results) / total, 3) if total else 0.0,
            "by_type": {t: sum(1 for c in case_results if c["type"] == t and c["status"] == "PASS") for t in sorted({c["type"] for c in case_results})},
        },
        "reliability": reliability,
        "cost": cost,
        "system_versions": {"git_commits": commits, "components_hashes": sorted({(c.get("manifest") or {}).get("components_hash") or "нет данных" for c in case_results})},
        "quality_gate": {"status": "PASS" if not reasons else "FAIL", "reasons": reasons or ["все условия выполнены"]},
        "cases": case_results,
    }
    (RESULTS / "eval_results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    write_report(results)
    print(f"\nPass rate: {pass_rate:.0%} ({passed}/{total}), Quality Gate: {results['quality_gate']['status']}")
    print(f"Отчет: {RESULTS / 'eval_report.md'}")
    return 0 if results["quality_gate"]["status"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
