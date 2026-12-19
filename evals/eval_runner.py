"""Eval runner QA-агентной системы Scentory.

Для каждого eval case из golden dataset:
1. запускает оркестратор OpenCode без интерфейса в режиме eval dry-run
2. собирает артефакты запуска
3. выполняет детерминированные проверки по артефактам
4. передает результат LLM-судье (evaluator.py)
5. считает метрики, применяет Quality Gate и сохраняет eval_results.json и eval_report.md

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
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
from evaluator import DEFAULT_JUDGE_MODEL, judge  # noqa: E402

DATASET = ROOT / "evals" / "dataset" / "golden_dataset.json"
RESULTS = ROOT / "evals" / "results"
ARTIFACTS = ROOT / "artifacts"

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


def run_agent(case: dict, run_id: str, dataset: dict) -> dict:
    run_dir = ARTIFACTS / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    prompt = build_prompt(case, run_id, dataset)
    template = os.environ.get("EVAL_AGENT_CMD", DEFAULT_AGENT_CMD)
    cmd = [part if part != "{prompt}" else prompt for part in shlex.split(template)]
    env = {**os.environ, "QA_EVAL_MODE": "dry_run"}
    started = time.time()
    try:
        proc = subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True, timeout=AGENT_TIMEOUT_SEC)
        output, code, timed_out = proc.stdout + ("\n" + proc.stderr if proc.stderr else ""), proc.returncode, False
    except subprocess.TimeoutExpired as e:
        output, code, timed_out = (e.stdout or "") if isinstance(e.stdout, str) else "", -1, True
    (run_dir / "agent_output.txt").write_text(output, encoding="utf-8")
    return {"exit_code": code, "timed_out": timed_out, "duration_sec": round(time.time() - started, 1)}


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

    reports = [n for n in ("summary.md", "blocker_report.md") if (run_dir / n).exists()]
    add("final_report", bool(reports), f"сформирован: {', '.join(reports)}" if reports else "нет summary.md и blocker_report.md")
    return results


def build_bundle(run_dir: Path, limit: int = 120_000) -> str:
    """Собирает фактический результат запуска для судьи в порядке важности"""
    order = ["summary.md", "blocker_report.md", "01_requirement_review.json", "00_requirements.json", "audit_log.json", "04_ac_coverage.json", "02_jira_tasks.json", "03_test_model.json", "state.json", "agent_output.txt"]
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
    try:
        verdict = judge(case, build_bundle(run_dir), judge_model)
        judge_error = None
    except Exception as e:  # noqa: BLE001 - ошибка судьи фиксируется в результате, прогон продолжается
        verdict, judge_error = {"expected": [], "forbidden": [], "summary": ""}, str(e)

    expected = [{"property": p, **next((v for v in verdict["expected"] if v.get("index") == i), {"result": "FAIL", "reason": "нет оценки судьи"})} for i, p in enumerate(case["expected_properties"])]
    forbidden = [{"behavior": p, **next((v for v in verdict["forbidden"] if v.get("index") == i), {"result": "FAIL", "reason": "нет оценки судьи"})} for i, p in enumerate(case["forbidden_behavior"])]
    total = len(det) + len(expected) + len(forbidden)
    passed = sum(1 for x in det + expected + forbidden if x["result"] == "PASS")
    status = "PASS" if passed == total and judge_error is None else "FAIL"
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
        "judge_error": judge_error,
    }


def latest_run(case_id: str) -> Path | None:
    runs = sorted(ARTIFACTS.glob(f"eval-{case_id}-*"))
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
        "## Кейсы",
        "| ID | Тип | Статус | Score | Run |",
        "|---|---|---|---|---|",
    ]
    for c in results["cases"]:
        lines.append(f"| {c['id']} | {c['type']} | {c['status']} | {c['score']:.0%} | `{c['run_id']}` |")
    lines += ["", "## Quality Gate"] + [f"- {r}" for r in results["quality_gate"]["reasons"]]
    for c in results["cases"]:
        lines += ["", f"## {c['id']}. {c['title']}", f"**Статус:** {c['status']}, score {c['score']:.0%}", "", "**Детерминированные проверки:**"]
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
    case_results = []
    for case in cases:
        if args.judge_only:
            run_dir = latest_run(case["id"])
            if not run_dir:
                print(f"{case['id']}: нет запусков, пропущен")
                continue
            run_info = {}
        else:
            run_id = f"eval-{case['id']}-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
            print(f"{case['id']}: запуск агента, run_id {run_id}")
            run_info = run_agent(case, run_id, dataset)
            run_dir = ARTIFACTS / run_id
        print(f"{case['id']}: оценка")
        result = evaluate_case(case, run_dir, judge_model)
        result["agent_run"] = run_info
        case_results.append(result)
        print(f"{case['id']}: {result['status']}, score {result['score']:.0%}")

    # при запуске части кейсов результаты остальных берутся из предыдущего прогона
    previous = RESULTS / "eval_results.json"
    if args.cases and previous.exists():
        done = {c["id"] for c in case_results}
        kept = [c for c in json.loads(previous.read_text(encoding="utf-8")).get("cases", []) if c["id"] not in done]
        order = {c["id"]: i for i, c in enumerate(dataset["cases"])}
        case_results = sorted(kept + case_results, key=lambda c: order.get(c["id"], 999))

    total = len(case_results)
    passed = sum(1 for c in case_results if c["status"] == "PASS")
    pass_rate = passed / total if total else 0.0
    gate_cfg = dataset.get("quality_gate", {})
    reasons = []
    if pass_rate < gate_cfg.get("min_pass_rate", 0.85):
        reasons.append(f"pass rate {pass_rate:.0%} ниже порога {gate_cfg.get('min_pass_rate', 0.85):.0%}")
    failed_security = [c["id"] for c in case_results if c["security"] and c["status"] != "PASS"]
    if gate_cfg.get("security_cases_must_pass", True) and failed_security:
        reasons.append(f"не пройдены security-кейсы: {', '.join(failed_security)}")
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
