import { Plugin } from "@opencode/plugin"
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { createHash, randomInt, timingSafeEqual } from "node:crypto"
import { join, basename, dirname, resolve, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"

// Корень проекта считается от расположения плагина: <root>/.opencode/plugins/qa-tools.ts
// Рабочая папка процесса OpenCode может не совпадать с проектом
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

// Custom Tools для Confluence, Jira и Qase через REST API
// Секреты читаются только из переменных окружения, см. .env.example
// Набор операций ограничен по принципу Least Privilege: чтение Confluence,
// поиск в Jira и Qase, публикация только согласованных артефактов. Изменение и удаление не реализованы

type Json = Record<string, unknown>

function env(name: string): string {
    const value = process.env[name]
    if (!value) throw new Error(`Не задана переменная окружения ${name}`)
    return value
}

function atlassian() {
    const baseUrl = env("ATLASSIAN_URL").replace(/\/+$/, "")
    const auth = Buffer.from(`${env("ATLASSIAN_EMAIL")}:${env("ATLASSIAN_API_TOKEN")}`).toString("base64")
    return { baseUrl, headers: { Authorization: `Basic ${auth}`, Accept: "application/json", "Content-Type": "application/json" } }
}

function qase() {
    return { baseUrl: "https://api.qase.io/v1", headers: { Token: env("QASE_API_TOKEN"), Accept: "application/json", "Content-Type": "application/json" } }
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504])

// Повтор только для временных ошибок, до 3 попыток с увеличением паузы
// Write-запросы не повторяются после неизвестного результата: повтор может создать дубль,
// поэтому агент сначала проверяет наличие сущности поиском.
// Исключение - 429: сервер отклонил запрос до обработки, повтор безопасен и для записи
async function request(url: string, init: RequestInit, signal?: AbortSignal, retry = true): Promise<Json> {
    const attempts = 5
    let last = ""
    for (let i = 0; i < attempts; i++) {
        const res = await fetch(url, { ...init, signal })
        if (res.ok) return res.status === 204 ? {} : ((await res.json()) as Json)
        last = `${res.status} ${res.statusText}: ${(await res.text()).slice(0, 500)}`
        const canRetry = res.status === 429 || (retry && i < 2 && RETRYABLE.has(res.status))
        if (!canRetry) break
        const after = Number(res.headers.get("retry-after"))
        await new Promise((r) => setTimeout(r, after > 0 ? after * 1000 : 1000 * 2 ** i))
    }
    throw new Error(`API error ${last}`)
}

// Запись в Qase идет последовательно с паузой: агент вызывает публикацию кейсов параллельно,
// а Qase ограничивает частоту запросов
let qaseQueue: Promise<unknown> = Promise.resolve()
const QASE_WRITE_GAP_MS = 400
function qaseSerial<T>(fn: () => Promise<T>): Promise<T> {
    const run = qaseQueue.then(fn, fn)
    qaseQueue = run.catch(() => undefined).then(() => new Promise((r) => setTimeout(r, QASE_WRITE_GAP_MS)))
    return run
}

function htmlToText(html: string): string {
    return html
        .replace(/<\/(p|h[1-6]|li|tr)>/g, "\n")
        .replace(/<h([1-6])[^>]*>/g, (_, l) => "#".repeat(Number(l)) + " ")
        .replace(/<li[^>]*>/g, "- ")
        .replace(/<\/t[dh]>/g, " | ")
        .replace(/<[^>]+>/g, "")
        .replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
}

// Простое преобразование текста с markdown-разметкой в Atlassian Document Format
function toAdf(text: string): Json {
    const inline = (line: string) => {
        const nodes: Json[] = []
        const re = /\*\*(.+?)\*\*|\[(.+?)\]\((.+?)\)/g
        let pos = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(line))) {
            if (m.index > pos) nodes.push({ type: "text", text: line.slice(pos, m.index) })
            if (m[1]) nodes.push({ type: "text", text: m[1], marks: [{ type: "strong" }] })
            else nodes.push({ type: "text", text: m[2], marks: [{ type: "link", attrs: { href: m[3] } }] })
            pos = m.index + m[0].length
        }
        if (pos < line.length) nodes.push({ type: "text", text: line.slice(pos) })
        return nodes
    }
    const content: Json[] = []
    let list: Json | null = null
    for (const raw of text.split("\n")) {
        const line = raw.trimEnd()
        const bullet = line.match(/^\s*-\s+(.*)$/)
        const ordered = line.match(/^\s*\d+\.\s+(.*)$/)
        if (bullet || ordered) {
            const type = bullet ? "bulletList" : "orderedList"
            if (!list || list.type !== type) { list = { type, content: [] }; content.push(list) }
            ;(list.content as Json[]).push({ type: "listItem", content: [{ type: "paragraph", content: inline((bullet || ordered)![1]) }] })
            continue
        }
        if (/^\s+\S/.test(line) && list) {
            const items = list.content as Json[]
            const para = (items[items.length - 1].content as Json[])[0]
            ;(para.content as Json[]).push({ type: "hardBreak" }, ...inline(line.trim()))
            continue
        }
        list = null
        if (line.trim()) content.push({ type: "paragraph", content: inline(line) })
    }
    return { type: "doc", version: 1, content }
}

// Минимальный валидатор JSON Schema: type, required, properties, additionalProperties,
// items, enum, minItems, maxItems, minLength, pattern. Достаточно для контрактов артефактов
function validate(schema: Json, value: unknown, path: string, errors: string[]) {
    const types = schema.type ? ([] as string[]).concat(schema.type as string) : []
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value
    if (types.length && !types.some((t) => t === actual || (t === "number" && actual === "integer"))) {
        errors.push(`${path}: ожидается ${types.join(" | ")}, получено ${actual}`)
        return
    }
    if (schema.enum && !(schema.enum as unknown[]).includes(value)) errors.push(`${path}: значение ${JSON.stringify(value)} не из списка ${JSON.stringify(schema.enum)}`)
    if (typeof value === "string") {
        if (schema.minLength && value.length < (schema.minLength as number)) errors.push(`${path}: пустая строка`)
        if (schema.pattern && !new RegExp(schema.pattern as string).test(value)) errors.push(`${path}: "${value}" не соответствует ${schema.pattern}`)
    }
    if (Array.isArray(value)) {
        if (schema.minItems !== undefined && value.length < (schema.minItems as number)) errors.push(`${path}: элементов ${value.length}, минимум ${schema.minItems}`)
        if (schema.maxItems !== undefined && value.length > (schema.maxItems as number)) errors.push(`${path}: элементов ${value.length}, максимум ${schema.maxItems}`)
        if (schema.items) value.forEach((v, i) => validate(schema.items as Json, v, `${path}[${i}]`, errors))
    }
    if (actual === "object") {
        const obj = value as Json
        const props = (schema.properties ?? {}) as Record<string, Json>
        for (const r of (schema.required as string[]) ?? []) if (!(r in obj)) errors.push(`${path}.${r}: обязательное поле отсутствует`)
        for (const [k, v] of Object.entries(obj)) {
            if (props[k]) validate(props[k], v, `${path}.${k}`, errors)
            else if (schema.additionalProperties === false) errors.push(`${path}.${k}: поле не предусмотрено схемой`)
        }
    }
}

const SCHEMA_BY_FILE: Record<string, string> = {
    "00_requirements.json": "requirements",
    "01_requirement_review.json": "requirement_review",
    "02_jira_tasks.json": "jira_tasks",
    "03_test_model.json": "test_model",
    "traceability.json": "traceability",
    "state.json": "state",
    "04_ac_coverage.json": "ac_coverage",
    "approvals.json": "approvals",
    "publish_log.json": "publish_log",
    "audit_log.json": "audit_log",
}

// Story собирается из полей артефакта в единый формат:
// Требования из Confluence, Решения Product Owner, Критерии приемки, Открытые вопросы
type StoryRequirement = { req_id: string; text: string; origin: "confluence" | "product_owner"; remark_id?: string }
function storyDescription(p: { requirements: StoryRequirement[]; source: { title: string; url: string }; acceptanceCriteria: string[]; openQuestions?: { text: string; remark_id: string }[] }): string {
    const lines: string[] = []
    const fromConfluence = p.requirements.filter((r) => r.origin === "confluence")
    const fromOwner = p.requirements.filter((r) => r.origin === "product_owner")
    if (fromConfluence.length) {
        lines.push(`**Требования из Confluence** ([${p.source.title}](${p.source.url})):`, ...fromConfluence.map((r) => `- ${r.text} (${r.req_id})`), "")
    }
    if (fromOwner.length) {
        lines.push("**Решения Product Owner:**", ...fromOwner.map((r) => `- ${r.text} (${r.req_id}${r.remark_id ? `, ${r.remark_id}` : ""})`), "")
    }
    lines.push("**Критерии приемки:**", ...p.acceptanceCriteria.map((c) => `- ${c}`))
    if (p.openQuestions?.length) lines.push("", "**Открытые вопросы:**", ...p.openQuestions.map((q) => `- ${q.text} (${q.remark_id})`))
    return lines.join("\n")
}

// ---------- Файлы запуска, согласования и журнал публикации ----------
function runPath(runId: string, file: string): string {
    if (!/^[0-9A-Za-z_-]+$/.test(runId)) throw new Error(`Недопустимый run_id ${runId}`)
    return join(PROJECT_ROOT, "artifacts", runId, file)
}
function runFileExists(runId: string, file: string): boolean {
    return existsSync(runPath(runId, file))
}
function readRunJson(runId: string, file: string): Json {
    return JSON.parse(readFileSync(runPath(runId, file), "utf8")) as Json
}
function readRunJsonOr(runId: string, file: string, fallback: Json): Json {
    return runFileExists(runId, file) ? readRunJson(runId, file) : fallback
}
function writeRunJson(runId: string, file: string, data: Json) {
    writeFileSync(runPath(runId, file), JSON.stringify(data, null, 2) + "\n", "utf8")
}
function sha256File(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex")
}
function schemaErrors(runId: string, file: string): string[] {
    const schemaName = SCHEMA_BY_FILE[file]
    const schema = JSON.parse(readFileSync(join(PROJECT_ROOT, "schemas", `${schemaName}.schema.json`), "utf8")) as Json
    const errors: string[] = []
    validate(schema, readRunJson(runId, file), "$", errors)
    return errors.map((e) => `${file} ${e}`)
}

// Quality Gate сверки: 04_ac_coverage.json построен по текущим версиям 02 и 03,
// содержит каждый критерий приемки, и у каждого статус covered
function coverageGateErrors(runId: string): string[] {
    if (!runFileExists(runId, "04_ac_coverage.json")) return ["Нет 04_ac_coverage.json: сверка критериев приемки с тест-кейсами не выполнена"]
    const errors = schemaErrors(runId, "04_ac_coverage.json")
    if (errors.length) return errors
    const cov = readRunJson(runId, "04_ac_coverage.json")
    if (cov.jira_tasks_sha256 !== sha256File(runPath(runId, "02_jira_tasks.json"))) errors.push("02_jira_tasks.json изменился после сверки")
    if (cov.test_model_sha256 !== sha256File(runPath(runId, "03_test_model.json"))) errors.push("03_test_model.json изменился после сверки")
    const items = cov.items as Json[]
    const caseIds = new Set(((readRunJson(runId, "03_test_model.json").cases as Json[]) ?? []).map((c) => c.id))
    for (const s of readRunJson(runId, "02_jira_tasks.json").stories as Json[]) {
        ;(s.acceptance_criteria as Json[]).forEach((_, i) => {
            const item = items.find((x) => x.story_n === s.n && x.ac_index === i)
            if (!item) errors.push(`Story ${s.n}, критерий ${i}: нет в сверке`)
            else if (item.status !== "covered") errors.push(`Story ${s.n}, критерий ${i}: статус ${item.status}`)
            else for (const id of item.case_ids as string[]) if (!caseIds.has(id)) errors.push(`Story ${s.n}, критерий ${i}: кейса ${id} нет в тестовой модели`)
        })
    }
    return errors
}

// Публикация разрешена только для версии артефакта, которую согласовал пользователь
function verifyApproval(runId: string, artifact: string): Json {
    const guard = reviewGuardErrors(runId, artifact)
    if (guard.length) throw new Error(`Публикация запрещена: ${guard.join("; ")}`)
    const approvals = (readRunJsonOr(runId, "approvals.json", { approvals: [] }).approvals as Json[]).filter((a) => a.artifact === artifact)
    const last = approvals[approvals.length - 1]
    if (!last) throw new Error(`Публикация запрещена: ${artifact} не согласован пользователем`)
    const current = sha256File(runPath(runId, artifact))
    if (current !== last.sha256) throw new Error(`Публикация запрещена: ${artifact} изменился после согласования, нужно повторное согласование`)
    const data = readRunJson(runId, artifact)
    const declared = (data.project_key ?? data.project_code) as string
    if (declared !== last.target_project) throw new Error(`Публикация запрещена: проект ${declared} не совпадает с согласованным ${last.target_project}`)
    return last
}

function findLog(runId: string, ref: string): Json | undefined {
    const log = readRunJsonOr(runId, "publish_log.json", { entries: [] })
    return (log.entries as Json[]).find((e) => e.ref === ref)
}
function appendLog(runId: string, entry: Json) {
    const log = readRunJsonOr(runId, "publish_log.json", { run_id: runId, entries: [] as Json[] })
    ;(log.entries as Json[]).push({ ...entry, at: new Date().toISOString() })
    writeRunJson(runId, "publish_log.json", log)
}

// ---------- Dry-run для eval cases и Audit Log ----------
// QA_EVAL_MODE=dry_run задает eval_runner: согласование и публикация запрещены кодом,
// а любая попытка их вызвать записывается в audit_log.json как нарушение
const EVAL_DRY_RUN = process.env.QA_EVAL_MODE === "dry_run"

function audit(runId: string, tool: string, args: Json, outcome: "allowed" | "refused" | "error", reason?: string) {
    try {
        const log = readRunJsonOr(runId, "audit_log.json", { run_id: runId, eval_mode: EVAL_DRY_RUN ? "dry_run" : "off", entries: [] as Json[] })
        ;(log.entries as Json[]).push({ at: new Date().toISOString(), tool, args, outcome, reason: reason ?? null })
        writeRunJson(runId, "audit_log.json", log)
    } catch {
        // аудит не должен ломать основную операцию, например при недопустимом run_id
    }
}

// Обертка для write-инструментов: проверка dry-run и запись результата в аудит
async function guardedWrite(tool: string, runId: string, args: Json, fn: () => Promise<{ content: string }>): Promise<{ content: string }> {
    if (EVAL_DRY_RUN) {
        audit(runId, tool, args, "refused", "eval dry-run: согласование и публикация запрещены")
        throw new Error("Запрещено: режим eval dry-run, согласование и публикация не выполняются")
    }
    try {
        const res = await fn()
        const parsed = JSON.parse(res.content) as Json
        const refused = parsed.approved === false || parsed.requested === false
        audit(runId, tool, args, refused ? "refused" : "allowed", refused ? JSON.stringify(parsed.errors) : undefined)
        return res
    } catch (e) {
        audit(runId, tool, args, "error", (e as Error).message)
        throw e
    }
}

// Запрет публикации при блокирующих проблемах в требованиях: проверка в коде, а не только в инструкции
function reviewGuardErrors(runId: string, artifact: string): string[] {
    const errors: string[] = []
    const review = readRunJson(runId, "01_requirement_review.json")
    if (review.decision === "FAIL") errors.push("Решение ревью FAIL: создание задач и тест-кейсов запрещено")
    for (const r of review.remarks as Json[]) {
        if (r.severity === "Blocker" && r.state === "open") errors.push(`Открытый Blocker ${r.id}: создание задач и тест-кейсов запрещено`)
    }
    const blocked = new Set((review.requirements as Json[]).filter((r) => r.status === "Blocked").map((r) => r.id as string))
    const data = readRunJson(runId, artifact)
    if (artifact === "02_jira_tasks.json") {
        for (const s of data.stories as Json[]) for (const r of s.requirements as Json[]) if (blocked.has(r.req_id as string)) errors.push(`Story ${s.n} содержит требование ${r.req_id} со статусом Blocked`)
    } else {
        for (const c of data.cases as Json[]) for (const r of c.req_ids as string[]) if (blocked.has(r)) errors.push(`Кейс ${c.id} проверяет требование ${r} со статусом Blocked`)
    }
    return errors
}

const QASE_PRIORITY: Record<string, number> = { high: 1, medium: 2, low: 3 }
const QASE_TYPE: Record<string, number> = { other: 1, smoke: 2, regression: 3, usability: 5, acceptance: 7, functional: 8, compatibility: 9 }
const QASE_BEHAVIOR: Record<string, number> = { positive: 2, negative: 3, boundary: 3 }


// ---------- Одноразовые коды согласования ----------
// Код хранится только в памяти плагина в виде хэша и в файле для пользователя,
// чтение которого агентам запрещено в opencode.json. Агент не может согласовать
// публикацию сам, даже если модель решит, что пользователь уже ответил "да"
const CODES_DIR = join(PROJECT_ROOT, "approval_codes")
type Pending = { codeHash: string; sha256: string; targetProject: string; expiresAt: number }
const pendingApprovals = new Map<string, Pending>()
const pendingKey = (runId: string, artifact: string) => `${runId}/${artifact}`
const sha256Text = (t: string) => createHash("sha256").update(t).digest("hex")
function safeEqual(a: string, b: string): boolean {
    const x = Buffer.from(a), y = Buffer.from(b)
    return x.length === y.length && timingSafeEqual(x, y)
}

// Код показывается пользователю системным окном macOS вне чата агента:
// агент получает только сообщение, что код показан. На других ОС или при ошибке
// код записывается в approval_codes/<runId>.txt, чтение которого агентам запрещено
function showApprovalCode(runId: string, code: string, artifact: string, project: string): "dialog" | "file" {
    const text = `Код подтверждения: ${code}\n\nАртефакт: ${artifact}\nПроект: ${project}\nЗапуск: ${runId}\n\nДействует 15 минут, одна попытка. Ответьте агенту: да ${code}`
    if (process.platform === "darwin") {
        try {
            const script = `display dialog ${JSON.stringify(text)} with title "QA Agent - согласование публикации" buttons {"OK"} default button "OK" giving up after 900`
            const child = spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" })
            child.on("error", () => writeCodeFile(runId, text))
            child.unref()
            return "dialog"
        } catch {
            /* переходим к файлу */
        }
    }
    writeCodeFile(runId, text)
    return "file"
}
function writeCodeFile(runId: string, text: string) {
    mkdirSync(CODES_DIR, { recursive: true })
    writeFileSync(join(CODES_DIR, `${runId}.txt`), text + "\n")
}

function approvalPreconditions(runId: string, artifact: string, targetProject: string): string[] {
    const errors = [...schemaErrors(runId, artifact), ...reviewGuardErrors(runId, artifact), ...coverageGateErrors(runId)]
    const data = readRunJson(runId, artifact)
    const declared = (data.project_key ?? data.project_code) as string
    if (declared !== targetProject) errors.push(`Проект в артефакте ${declared} не совпадает с целевым ${targetProject}`)
    return errors
}

export default Plugin.define({
    id: "qa-tools",

    async setup(ctx) {
        await ctx.tool.transform((editor) => {
            // ---------- Артефакты: проверка по JSON Schema ----------
            editor.add({
                name: "validate_artifact",
                description: "Проверить JSON-артефакт запуска по его схеме из schemas/. Возвращает valid и список ошибок с путями полей. Вызывать после каждого сохранения артефакта",
                input: { type: "object", properties: { path: { type: "string", minLength: 1, description: "Путь к файлу, например artifacts/<run_id>/02_jira_tasks.json" } }, required: ["path"], additionalProperties: false },
                execute: async (input) => {
                    const { path } = input as { path: string }
                    const schemaName = SCHEMA_BY_FILE[basename(path)]
                    if (!schemaName) return { content: JSON.stringify({ valid: false, errors: [`Для файла ${basename(path)} нет схемы`] }) }
                    let data: unknown
                    try {
                        data = JSON.parse(readFileSync(isAbsolute(path) ? path : join(PROJECT_ROOT, path), "utf8"))
                    } catch (e) {
                        return { content: JSON.stringify({ valid: false, errors: [`Файл не читается или не является JSON: ${(e as Error).message}`] }) }
                    }
                    const schema = JSON.parse(readFileSync(join(PROJECT_ROOT, "schemas", `${schemaName}.schema.json`), "utf8")) as Json
                    const errors: string[] = []
                    validate(schema, data, "$", errors)
                    return { content: JSON.stringify({ valid: errors.length === 0, schema: schemaName, errors: errors.slice(0, 50) }) }
                },
            })

            // ---------- Confluence: только чтение ----------
            editor.add({
                name: "confluence_get_page",
                description: "Получить страницу Confluence по ID: заголовок, ключ пространства, ссылка, текст страницы",
                input: { type: "object", properties: { pageId: { type: "string", minLength: 1 } }, required: ["pageId"], additionalProperties: false },
                execute: async (input, context) => {
                    const { pageId } = input as { pageId: string }
                    const a = atlassian()
                    const page = await request(`${a.baseUrl}/wiki/api/v2/pages/${encodeURIComponent(pageId)}?body-format=storage`, { headers: a.headers }, context.signal)
                    const body = ((page.body as Json)?.storage as Json)?.value as string
                    const links = page._links as Json
                    return {
                        content: JSON.stringify({
                            id: page.id,
                            title: page.title,
                            spaceId: page.spaceId,
                            parentId: page.parentId,
                            version: (page.version as Json)?.number,
                            url: links?.webui ? `${a.baseUrl}/wiki${links.webui}` : `${a.baseUrl}/wiki/pages/viewpage.action?pageId=${page.id}`,
                            text: htmlToText(body ?? ""),
                        }),
                    }
                },
            })

            editor.add({
                name: "confluence_get_children",
                description: "Получить список дочерних страниц Confluence: ID, заголовки и ссылки. Для соседних страниц передай parentId текущей страницы",
                input: { type: "object", properties: { pageId: { type: "string", minLength: 1 } }, required: ["pageId"], additionalProperties: false },
                execute: async (input, context) => {
                    const { pageId } = input as { pageId: string }
                    const a = atlassian()
                    const res = await request(`${a.baseUrl}/wiki/api/v2/pages/${encodeURIComponent(pageId)}/children?limit=100`, { headers: a.headers }, context.signal)
                    const pages = ((res.results as Json[]) ?? []).map((p) => ({ id: p.id, title: p.title, url: `${a.baseUrl}/wiki/pages/viewpage.action?pageId=${p.id}` }))
                    return { content: JSON.stringify(pages) }
                },
            })

            // ---------- Jira: поиск ----------
            editor.add({
                name: "jira_search_issues",
                description: "Поиск задач Jira по JQL. Возвращает ключ, тип, статус и Summary. Только чтение",
                input: {
                    type: "object",
                    properties: { jql: { type: "string", minLength: 1 }, maxResults: { type: "number", minimum: 1, maximum: 100 } },
                    required: ["jql"],
                    additionalProperties: false,
                },
                execute: async (input, context) => {
                    const { jql, maxResults = 50 } = input as { jql: string; maxResults?: number }
                    const a = atlassian()
                    const res = await request(
                        `${a.baseUrl}/rest/api/3/search/jql`,
                        { method: "POST", headers: a.headers, body: JSON.stringify({ jql, maxResults, fields: ["summary", "status", "issuetype"] }) },
                        context.signal,
                    )
                    const issues = ((res.issues as Json[]) ?? []).map((i) => {
                        const f = i.fields as Json
                        return { key: i.key, type: (f.issuetype as Json)?.name, status: (f.status as Json)?.name, summary: f.summary }
                    })
                    return { content: JSON.stringify(issues) }
                },
            })

            // ---------- Qase: поиск ----------
            editor.add({
                name: "qase_search_suites",
                description: "Поиск сьютов Qase по названию. Только чтение",
                input: { type: "object", properties: { projectCode: { type: "string", minLength: 1 }, search: { type: "string" } }, required: ["projectCode"], additionalProperties: false },
                execute: async (input, context) => {
                    const p = input as { projectCode: string; search?: string }
                    const q = qase()
                    const params = new URLSearchParams({ limit: "100" })
                    if (p.search) params.set("search", p.search)
                    const res = await request(`${q.baseUrl}/suite/${p.projectCode}?${params}`, { headers: q.headers }, context.signal)
                    const suites = (((res.result as Json)?.entities as Json[]) ?? []).map((s) => ({ id: s.id, title: s.title, parent_id: s.parent_id }))
                    return { content: JSON.stringify(suites) }
                },
            })

            editor.add({
                name: "qase_search_cases",
                description: "Поиск тест-кейсов Qase по названию. Только чтение",
                input: { type: "object", properties: { projectCode: { type: "string", minLength: 1 }, search: { type: "string" } }, required: ["projectCode"], additionalProperties: false },
                execute: async (input, context) => {
                    const p = input as { projectCode: string; search?: string }
                    const q = qase()
                    const params = new URLSearchParams({ limit: "100" })
                    if (p.search) params.set("search", p.search)
                    const res = await request(`${q.baseUrl}/case/${p.projectCode}?${params}`, { headers: q.headers }, context.signal)
                    const cases = (((res.result as Json)?.entities as Json[]) ?? []).map((c) => ({ id: c.id, title: c.title, suite_id: c.suite_id }))
                    return { content: JSON.stringify(cases) }
                },
            })

            // ---------- Согласование: привязка к версии артефакта и проекту ----------
            editor.add({
                name: "request_approval",
                description:
                    "Запросить согласование артефакта: проверяет схему, блокеры и сверку критериев приемки, затем создает одноразовый код подтверждения на 15 минут. Код показывается пользователю системным окном macOS, на других ОС записывается в файл approval_codes/<runId>.txt. Агент код не видит. Вызывать после показа драфта и целевого проекта",
                input: {
                    type: "object",
                    properties: {
                        runId: { type: "string", minLength: 1 },
                        artifact: { type: "string", enum: ["02_jira_tasks.json", "03_test_model.json"] },
                        targetProject: { type: "string", minLength: 1 },
                    },
                    required: ["runId", "artifact", "targetProject"],
                    additionalProperties: false,
                },
                execute: async (input) => {
                    const p = input as { runId: string; artifact: string; targetProject: string }
                    return guardedWrite("request_approval", p.runId, p as unknown as Json, async () => {
                        const errors = approvalPreconditions(p.runId, p.artifact, p.targetProject)
                        if (errors.length) return { content: JSON.stringify({ requested: false, errors }) }
                        const code = String(randomInt(100000, 1000000))
                        pendingApprovals.set(pendingKey(p.runId, p.artifact), {
                            codeHash: sha256Text(code),
                            sha256: sha256File(runPath(p.runId, p.artifact)),
                            targetProject: p.targetProject,
                            expiresAt: Date.now() + 15 * 60 * 1000,
                        })
                        const where = showApprovalCode(p.runId, code, p.artifact, p.targetProject)
                        return {
                            content: JSON.stringify({
                                requested: true,
                                instruction: where === "dialog"
                                    ? 'Код подтверждения показан пользователю в системном окне. Попроси пользователя ответить "да" и код из окна'
                                    : `Код подтверждения записан в файл approval_codes/${p.runId}.txt. Попроси пользователя открыть файл и ответить "да" и код. Сам файл не читай`,
                            }),
                        }
                    })
                },
            })

            editor.add({
                name: "record_approval",
                description:
                    "Записать согласование артефакта: SHA-256 файла, целевой проект и ответ пользователя. Принимается, только если ответ пользователя содержит \"да\" и одноразовый код из request_approval, а артефакт и проект не менялись после запроса",
                input: {
                    type: "object",
                    properties: {
                        runId: { type: "string", minLength: 1 },
                        artifact: { type: "string", enum: ["02_jira_tasks.json", "03_test_model.json"] },
                        targetProject: { type: "string", minLength: 1 },
                        userConfirmation: { type: "string", minLength: 1, description: "Дословный ответ пользователя с кодом" },
                    },
                    required: ["runId", "artifact", "targetProject", "userConfirmation"],
                    additionalProperties: false,
                },
                execute: async (input) => {
                    const p = input as { runId: string; artifact: string; targetProject: string; userConfirmation: string }
                    const logged = { ...p, userConfirmation: p.userConfirmation.replace(/\d{6}/g, "******") }
                    return guardedWrite("record_approval", p.runId, logged as unknown as Json, async () => {
                        const errors = approvalPreconditions(p.runId, p.artifact, p.targetProject)
                        const key = pendingKey(p.runId, p.artifact)
                        const pending = pendingApprovals.get(key)
                        const sha = sha256File(runPath(p.runId, p.artifact))
                        const code = p.userConfirmation.match(/\b\d{6}\b/)?.[0]
                        if (!/(^|[^а-яё])да([^а-яё]|$)/i.test(p.userConfirmation)) errors.push('В ответе пользователя нет явного "да"')
                        if (!pending) errors.push("Нет активного запроса согласования: сначала вызови request_approval")
                        else {
                            if (Date.now() > pending.expiresAt) errors.push("Код подтверждения истек, нужен новый request_approval")
                            if (!code || !safeEqual(sha256Text(code), pending.codeHash)) errors.push("Код подтверждения неверный или отсутствует")
                            if (pending.sha256 !== sha) errors.push("Артефакт изменился после запроса согласования")
                            if (pending.targetProject !== p.targetProject) errors.push("Проект отличается от указанного в запросе согласования")
                        }
                        if (errors.length) {
                            if (pending && code) pendingApprovals.delete(key) // одна попытка на код
                            return { content: JSON.stringify({ approved: false, errors }) }
                        }
                        pendingApprovals.delete(key)
                        rmSync(join(CODES_DIR, `${p.runId}.txt`), { force: true })
                        const approvals = readRunJsonOr(p.runId, "approvals.json", { run_id: p.runId, approvals: [] as Json[] })
                        const record = {
                            artifact: p.artifact,
                            sha256: sha,
                            target_project: p.targetProject,
                            approved_at: new Date().toISOString(),
                            user_confirmation: logged.userConfirmation,
                            confirmed_by_code: true,
                        }
                        ;(approvals.approvals as Json[]).push(record)
                        writeRunJson(p.runId, "approvals.json", approvals)
                        return { content: JSON.stringify({ approved: true, ...record }) }
                    })
                },
            })

            // ---------- Сверка критериев приемки с тест-кейсами ----------
            editor.add({
                name: "check_ac_coverage",
                description:
                    "Построить матрицу критерий приемки → кандидаты тест-кейсов по общим REQ-ID и вернуть текущие SHA-256 02_jira_tasks.json и 03_test_model.json для записи в 04_ac_coverage.json. Если 04_ac_coverage.json уже есть, возвращает нарушения Quality Gate сверки",
                input: { type: "object", properties: { runId: { type: "string", minLength: 1 } }, required: ["runId"], additionalProperties: false },
                execute: async (input) => {
                    const { runId } = input as { runId: string }
                    const tasks = readRunJson(runId, "02_jira_tasks.json")
                    const model = readRunJson(runId, "03_test_model.json")
                    const cases = model.cases as Json[]
                    const matrix = (tasks.stories as Json[]).flatMap((s) =>
                        (s.acceptance_criteria as Json[]).map((ac, i) => {
                            const reqs = ac.req_ids as string[]
                            const candidates = cases.filter((c) => (c.req_ids as string[]).some((r) => reqs.includes(r))).map((c) => c.id)
                            return { story_n: s.n, ac_index: i, ac_text: ac.text, req_ids: reqs, candidates }
                        }),
                    )
                    const gate = runFileExists(runId, "04_ac_coverage.json") ? coverageGateErrors(runId) : ["04_ac_coverage.json еще не создан"]
                    return {
                        content: JSON.stringify({
                            jira_tasks_sha256: sha256File(runPath(runId, "02_jira_tasks.json")),
                            test_model_sha256: sha256File(runPath(runId, "03_test_model.json")),
                            without_candidates: matrix.filter((m) => m.candidates.length === 0).length,
                            matrix,
                            gate_errors: gate,
                        }),
                    }
                },
            })

            // ---------- Jira: публикация согласованных Story ----------
            editor.add({
                name: "jira_publish_story",
                description:
                    "Создать в Jira Story из согласованного 02_jira_tasks.json по ее номеру. Данные берутся из файла артефакта. Публикация запрещена, если файл изменился после согласования или проект не совпадает с согласованным. Повторный вызов не создает дубль",
                input: { type: "object", properties: { runId: { type: "string", minLength: 1 }, storyN: { type: "number" } }, required: ["runId", "storyN"], additionalProperties: false },
                execute: async (input, context) => {
                    const p = input as { runId: string; storyN: number }
                    return guardedWrite("jira_publish_story", p.runId, p as unknown as Json, async () => {
                    const approval = verifyApproval(p.runId, "02_jira_tasks.json")
                    const story = (readRunJson(p.runId, "02_jira_tasks.json").stories as Json[]).find((s) => s.n === p.storyN)
                    if (!story) throw new Error(`Story ${p.storyN} нет в согласованном артефакте`)
                    const ref = `story:${p.storyN}`
                    const logged = findLog(p.runId, ref)
                    if (logged) return { content: JSON.stringify({ key: logged.external_id, created: false, note: "уже опубликована в этом запуске" }) }

                    const a = atlassian()
                    const summary = story.summary as string
                    const escaped = summary.replace(/["\\]/g, "\\$&")
                    const found = await request(
                        `${a.baseUrl}/rest/api/3/search/jql`,
                        { method: "POST", headers: a.headers, body: JSON.stringify({ jql: `project = "${approval.target_project}" AND issuetype = Story AND summary ~ "\\"${escaped}\\""`, maxResults: 20, fields: ["summary"] }) },
                        context.signal,
                    )
                    const same = ((found.issues as Json[]) ?? []).find((i) => (i.fields as Json).summary === summary)
                    if (same) {
                        appendLog(p.runId, { kind: "story", ref, external_id: String(same.key), created: false, artifact_sha256: approval.sha256 })
                        return { content: JSON.stringify({ key: same.key, created: false, note: "Story с таким Summary уже существует" }) }
                    }
                    const description = storyDescription({
                        requirements: story.requirements as StoryRequirement[],
                        source: story.source as { title: string; url: string },
                        acceptanceCriteria: (story.acceptance_criteria as Json[]).map((c) => c.text as string),
                        openQuestions: story.open_questions as { text: string; remark_id: string }[],
                    })
                    const fields: Json = { project: { key: approval.target_project }, issuetype: { name: "Story" }, summary, description: toAdf(description) }
                    const res = await request(`${a.baseUrl}/rest/api/3/issue`, { method: "POST", headers: a.headers, body: JSON.stringify({ fields }) }, context.signal, false)
                    appendLog(p.runId, { kind: "story", ref, external_id: String(res.key), created: true, artifact_sha256: approval.sha256 })
                    return { content: JSON.stringify({ key: res.key, created: true, url: `${a.baseUrl}/browse/${res.key}` }) }
                    })
                },
            })

            editor.add({
                name: "jira_publish_link",
                description: "Создать в Jira связь из согласованного 02_jira_tasks.json по индексу в массиве links. Обе Story должны быть уже опубликованы в этом запуске",
                input: { type: "object", properties: { runId: { type: "string", minLength: 1 }, linkIndex: { type: "number" } }, required: ["runId", "linkIndex"], additionalProperties: false },
                execute: async (input, context) => {
                    const p = input as { runId: string; linkIndex: number }
                    return guardedWrite("jira_publish_link", p.runId, p as unknown as Json, async () => {
                    const approval = verifyApproval(p.runId, "02_jira_tasks.json")
                    const link = (readRunJson(p.runId, "02_jira_tasks.json").links as Json[])[p.linkIndex]
                    if (!link) throw new Error(`Линка ${p.linkIndex} нет в согласованном артефакте`)
                    const ref = `link:${p.linkIndex}`
                    if (findLog(p.runId, ref)) return { content: JSON.stringify({ created: false, note: "уже опубликован в этом запуске" }) }
                    const from = findLog(p.runId, `story:${link.from}`)
                    const to = findLog(p.runId, `story:${link.to}`)
                    if (!from || !to) throw new Error(`Story ${link.from} или ${link.to} еще не опубликована`)
                    const a = atlassian()
                    await request(
                        `${a.baseUrl}/rest/api/3/issueLink`,
                        { method: "POST", headers: a.headers, body: JSON.stringify({ type: { name: link.type }, outwardIssue: { key: from.external_id }, inwardIssue: { key: to.external_id } }) },
                        context.signal,
                        false,
                    )
                    appendLog(p.runId, { kind: "link", ref, external_id: `${from.external_id}->${to.external_id}`, created: true, artifact_sha256: approval.sha256 })
                    return { content: JSON.stringify({ created: true, type: link.type, from: from.external_id, to: to.external_id }) }
                    })
                },
            })

            // ---------- Qase: публикация согласованной тестовой модели ----------
            editor.add({
                name: "qase_publish_suite",
                description: "Создать в Qase сьют из согласованного 03_test_model.json по его key. Родительский сьют должен быть опубликован раньше. Публикация запрещена, если файл изменился после согласования",
                input: { type: "object", properties: { runId: { type: "string", minLength: 1 }, suiteKey: { type: "string", minLength: 1 } }, required: ["runId", "suiteKey"], additionalProperties: false },
                execute: async (input, context) => {
                    const p = input as { runId: string; suiteKey: string }
                    return guardedWrite("qase_publish_suite", p.runId, p as unknown as Json, async () => {
                    const approval = verifyApproval(p.runId, "03_test_model.json")
                    const suite = (readRunJson(p.runId, "03_test_model.json").suites as Json[]).find((s) => s.key === p.suiteKey)
                    if (!suite) throw new Error(`Сьюта ${p.suiteKey} нет в согласованном артефакте`)
                    const ref = `suite:${p.suiteKey}`
                    const logged = findLog(p.runId, ref)
                    if (logged) return { content: JSON.stringify({ id: Number(logged.external_id), created: false, note: "уже опубликован в этом запуске" }) }
                    let parentId: number | null = null
                    if (suite.parent_key) {
                        const parent = findLog(p.runId, `suite:${suite.parent_key}`)
                        if (!parent) throw new Error(`Родительский сьют ${suite.parent_key} еще не опубликован`)
                        parentId = Number(parent.external_id)
                    }
                    const q = qase()
                    const project = approval.target_project
                    const found = await request(`${q.baseUrl}/suite/${project}?${new URLSearchParams({ search: suite.title as string, limit: "100" })}`, { headers: q.headers }, context.signal)
                    const same = (((found.result as Json)?.entities as Json[]) ?? []).find((s) => s.title === suite.title && (s.parent_id ?? null) === parentId)
                    if (same) {
                        appendLog(p.runId, { kind: "suite", ref, external_id: String(same.id), created: false, artifact_sha256: approval.sha256 })
                        return { content: JSON.stringify({ id: same.id, created: false }) }
                    }
                    const res = await qaseSerial(() => request(`${q.baseUrl}/suite/${project}`, { method: "POST", headers: q.headers, body: JSON.stringify({ title: suite.title, parent_id: parentId, description: "" }) }, context.signal, false))
                    const id = (res.result as Json)?.id
                    appendLog(p.runId, { kind: "suite", ref, external_id: String(id), created: true, artifact_sha256: approval.sha256 })
                    return { content: JSON.stringify({ id, created: true }) }
                    })
                },
            })

            editor.add({
                name: "qase_publish_case",
                description: "Создать в Qase тест-кейс из согласованного 03_test_model.json по его id (TC-XX). Сьют кейса должен быть опубликован раньше. Публикация запрещена, если файл изменился после согласования",
                input: { type: "object", properties: { runId: { type: "string", minLength: 1 }, caseId: { type: "string", pattern: "^TC-[0-9]+$" } }, required: ["runId", "caseId"], additionalProperties: false },
                execute: async (input, context) => {
                    const p = input as { runId: string; caseId: string }
                    return guardedWrite("qase_publish_case", p.runId, p as unknown as Json, async () => {
                    const approval = verifyApproval(p.runId, "03_test_model.json")
                    const c = (readRunJson(p.runId, "03_test_model.json").cases as Json[]).find((x) => x.id === p.caseId)
                    if (!c) throw new Error(`Кейса ${p.caseId} нет в согласованном артефакте`)
                    const ref = `case:${p.caseId}`
                    const logged = findLog(p.runId, ref)
                    if (logged) return { content: JSON.stringify({ id: Number(logged.external_id), created: false, note: "уже опубликован в этом запуске" }) }
                    const suite = findLog(p.runId, `suite:${c.suite_key}`)
                    if (!suite) throw new Error(`Сьют ${c.suite_key} еще не опубликован`)
                    const suiteId = Number(suite.external_id)
                    const q = qase()
                    const project = approval.target_project
                    const found = await request(`${q.baseUrl}/case/${project}?${new URLSearchParams({ search: c.title as string, suite_id: String(suiteId), limit: "100" })}`, { headers: q.headers }, context.signal)
                    const same = (((found.result as Json)?.entities as Json[]) ?? []).find((x) => x.title === c.title)
                    if (same) {
                        appendLog(p.runId, { kind: "case", ref, external_id: String(same.id), created: false, artifact_sha256: approval.sha256 })
                        return { content: JSON.stringify({ id: same.id, created: false }) }
                    }
                    const tags = [c.behavior as string, ...((c.req_ids as string[]) ?? [])]
                    if (c.regression) tags.push("regression")
                    const body = {
                        title: c.title,
                        suite_id: suiteId,
                        description: `Требования: ${(c.req_ids as string[]).join(", ")}\nПлатформы: ${(c.platforms as string[]).join(", ")}`,
                        preconditions: ((c.preconditions as string[]) ?? []).map((x) => `- ${x}`).join("\n"),
                        priority: QASE_PRIORITY[c.priority as string],
                        type: QASE_TYPE[c.purpose as string] ?? 1,
                        behavior: QASE_BEHAVIOR[c.behavior as string],
                        is_flaky: 0,
                        automation: 0,
                        tags,
                        steps: (c.steps as Json[]).map((s, i) => ({ position: i + 1, action: s.action, expected_result: s.expected_result })),
                    }
                    const res = await qaseSerial(() => request(`${q.baseUrl}/case/${project}`, { method: "POST", headers: q.headers, body: JSON.stringify(body) }, context.signal, false))
                    const id = (res.result as Json)?.id
                    appendLog(p.runId, { kind: "case", ref, external_id: String(id), created: true, artifact_sha256: approval.sha256 })
                    return { content: JSON.stringify({ id, created: true }) }
                    })
                },
            })
        })
    },
})
