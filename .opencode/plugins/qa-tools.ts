import { Plugin } from "@opencode/plugin"
import { readFileSync } from "node:fs"
import { join, basename, dirname, resolve, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"

// Корень проекта считается от расположения плагина: <root>/.opencode/plugins/qa-tools.ts
// Рабочая папка процесса OpenCode может не совпадать с проектом
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

// Custom Tools для Confluence, Jira и Qase через REST API
// Секреты читаются только из переменных окружения, см. .env.example
// Набор операций ограничен по принципу Least Privilege: чтение Confluence,
// поиск и создание в Jira и Qase. Изменение и удаление не реализованы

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
// Write-запросы не повторяются автоматически: повтор после неизвестного результата
// может создать дубль, поэтому агент сначала проверяет наличие сущности поиском
async function request(url: string, init: RequestInit, signal?: AbortSignal, retry = true): Promise<Json> {
    const attempts = retry ? 3 : 1
    let last = ""
    for (let i = 0; i < attempts; i++) {
        const res = await fetch(url, { ...init, signal })
        if (res.ok) return res.status === 204 ? {} : ((await res.json()) as Json)
        last = `${res.status} ${res.statusText}: ${(await res.text()).slice(0, 500)}`
        if (!RETRYABLE.has(res.status)) break
        await new Promise((r) => setTimeout(r, 1000 * 2 ** i))
    }
    throw new Error(`API error ${last}`)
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

const QASE_PRIORITY: Record<string, number> = { high: 1, medium: 2, low: 3 }
const QASE_TYPE: Record<string, number> = { other: 1, smoke: 2, regression: 3, usability: 5, acceptance: 7, functional: 8, compatibility: 9 }
const QASE_BEHAVIOR: Record<string, number> = { positive: 2, negative: 3, boundary: 3 }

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

            // ---------- Jira: поиск и создание ----------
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

            editor.add({
                name: "jira_create_story",
                description:
                    "Создать новую Story в Jira. Перед созданием выполняет поиск Story с тем же Summary в проекте: если найдена, новая не создается и возвращается существующий ключ (created=false). Вызывать только после явного подтверждения пользователя",
                input: {
                    type: "object",
                    properties: {
                        projectKey: { type: "string", minLength: 1 },
                        summary: { type: "string", minLength: 1, maxLength: 255 },
                        requirements: {
                            type: "array",
                            minItems: 1,
                            description: "Требования Story из артефакта без изменений",
                            items: {
                                type: "object",
                                properties: { req_id: { type: "string" }, text: { type: "string" }, origin: { type: "string", enum: ["confluence", "product_owner"] }, remark_id: { type: "string" } },
                                required: ["req_id", "text", "origin"],
                                additionalProperties: false,
                            },
                        },
                        source: { type: "object", properties: { title: { type: "string" }, url: { type: "string" } }, required: ["title", "url"], additionalProperties: false },
                        acceptanceCriteria: { type: "array", minItems: 1, maxItems: 8, items: { type: "string" }, description: "Тексты критериев приемки из поля text" },
                        openQuestions: { type: "array", items: { type: "object", properties: { text: { type: "string" }, remark_id: { type: "string" } }, required: ["text", "remark_id"], additionalProperties: false } },
                        labels: { type: "array", items: { type: "string" } },
                        fixVersion: { type: "string" },
                        epicKey: { type: "string" },
                        assigneeAccountId: { type: "string" },
                    },
                    required: ["projectKey", "summary", "requirements", "source", "acceptanceCriteria"],
                    additionalProperties: false,
                },
                execute: async (input, context) => {
                    const p = input as {
                        projectKey: string; summary: string; requirements: StoryRequirement[]; source: { title: string; url: string }
                        acceptanceCriteria: string[]; openQuestions?: { text: string; remark_id: string }[]; labels?: string[]; fixVersion?: string; epicKey?: string; assigneeAccountId?: string
                    }
                    const a = atlassian()
                    const escaped = p.summary.replace(/["\\]/g, "\\$&")
                    const found = await request(
                        `${a.baseUrl}/rest/api/3/search/jql`,
                        { method: "POST", headers: a.headers, body: JSON.stringify({ jql: `project = "${p.projectKey}" AND issuetype = Story AND summary ~ "\\"${escaped}\\""`, maxResults: 20, fields: ["summary"] }) },
                        context.signal,
                    )
                    const same = ((found.issues as Json[]) ?? []).find((i) => (i.fields as Json).summary === p.summary)
                    if (same) return { content: JSON.stringify({ key: same.key, created: false, note: "Story с таким Summary уже существует" }) }

                    const fields: Json = {
                        project: { key: p.projectKey },
                        issuetype: { name: "Story" },
                        summary: p.summary,
                        description: toAdf(storyDescription(p)),
                    }
                    if (p.labels?.length) fields.labels = p.labels
                    if (p.fixVersion) fields.fixVersions = [{ name: p.fixVersion }]
                    if (p.epicKey) fields.parent = { key: p.epicKey }
                    if (p.assigneeAccountId) fields.assignee = { accountId: p.assigneeAccountId }
                    const res = await request(`${a.baseUrl}/rest/api/3/issue`, { method: "POST", headers: a.headers, body: JSON.stringify({ fields }) }, context.signal, false)
                    return { content: JSON.stringify({ key: res.key, created: true, url: `${a.baseUrl}/browse/${res.key}` }) }
                },
            })

            editor.add({
                name: "jira_link_issues",
                description: "Создать связь между двумя задачами Jira: Relates или Blocks. Вызывать только для задач, созданных в текущем запуске",
                input: {
                    type: "object",
                    properties: {
                        type: { type: "string", enum: ["Relates", "Blocks"] },
                        outwardKey: { type: "string", description: "Для Blocks: задача, которая блокирует" },
                        inwardKey: { type: "string", description: "Для Blocks: задача, которая заблокирована" },
                    },
                    required: ["type", "outwardKey", "inwardKey"],
                    additionalProperties: false,
                },
                execute: async (input, context) => {
                    const p = input as { type: string; outwardKey: string; inwardKey: string }
                    const a = atlassian()
                    await request(
                        `${a.baseUrl}/rest/api/3/issueLink`,
                        { method: "POST", headers: a.headers, body: JSON.stringify({ type: { name: p.type }, outwardIssue: { key: p.outwardKey }, inwardIssue: { key: p.inwardKey } }) },
                        context.signal,
                        false,
                    )
                    return { content: JSON.stringify({ linked: true, ...p }) }
                },
            })

            // ---------- Qase: поиск и создание ----------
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

            editor.add({
                name: "qase_create_suite",
                description: "Создать сьют Qase. Если сьют с таким названием и родителем уже есть, возвращает его ID (created=false). Вызывать только после явного подтверждения пользователя",
                input: {
                    type: "object",
                    properties: { projectCode: { type: "string", minLength: 1 }, title: { type: "string", minLength: 1 }, parentId: { type: "number" }, description: { type: "string" } },
                    required: ["projectCode", "title"],
                    additionalProperties: false,
                },
                execute: async (input, context) => {
                    const p = input as { projectCode: string; title: string; parentId?: number; description?: string }
                    const q = qase()
                    const found = await request(`${q.baseUrl}/suite/${p.projectCode}?${new URLSearchParams({ search: p.title, limit: "100" })}`, { headers: q.headers }, context.signal)
                    const same = (((found.result as Json)?.entities as Json[]) ?? []).find((s) => s.title === p.title && (s.parent_id ?? null) === (p.parentId ?? null))
                    if (same) return { content: JSON.stringify({ id: same.id, created: false }) }
                    const res = await request(
                        `${q.baseUrl}/suite/${p.projectCode}`,
                        { method: "POST", headers: q.headers, body: JSON.stringify({ title: p.title, parent_id: p.parentId ?? null, description: p.description ?? "" }) },
                        context.signal,
                        false,
                    )
                    return { content: JSON.stringify({ id: (res.result as Json)?.id, created: true }) }
                },
            })

            editor.add({
                name: "qase_create_case",
                description:
                    "Создать тест-кейс Qase. Если кейс с таким названием уже есть в этом сьюте, возвращает его ID (created=false). Вызывать только после явного подтверждения пользователя",
                input: {
                    type: "object",
                    properties: {
                        projectCode: { type: "string", minLength: 1 },
                        suiteId: { type: "number" },
                        title: { type: "string", minLength: 1 },
                        description: { type: "string", description: "Требования REQ-ID, платформы, ссылки на первоисточник" },
                        preconditions: { type: "string" },
                        purpose: { type: "string", enum: ["smoke", "acceptance", "functional", "regression", "compatibility", "usability", "other"] },
                        behavior: { type: "string", enum: ["positive", "negative", "boundary"] },
                        priority: { type: "string", enum: ["high", "medium", "low"] },
                        regression: { type: "boolean" },
                        tags: { type: "array", items: { type: "string" } },
                        steps: {
                            type: "array",
                            minItems: 1,
                            items: {
                                type: "object",
                                properties: { action: { type: "string", minLength: 1 }, expected_result: { type: "string", minLength: 1 } },
                                required: ["action", "expected_result"],
                                additionalProperties: false,
                            },
                        },
                    },
                    required: ["projectCode", "suiteId", "title", "purpose", "behavior", "priority", "steps"],
                    additionalProperties: false,
                },
                execute: async (input, context) => {
                    const p = input as {
                        projectCode: string; suiteId: number; title: string; description?: string; preconditions?: string
                        purpose: string; behavior: string; priority: string; regression?: boolean; tags?: string[]
                        steps: { action: string; expected_result: string }[]
                    }
                    const q = qase()
                    const found = await request(`${q.baseUrl}/case/${p.projectCode}?${new URLSearchParams({ search: p.title, suite_id: String(p.suiteId), limit: "100" })}`, { headers: q.headers }, context.signal)
                    const same = (((found.result as Json)?.entities as Json[]) ?? []).find((c) => c.title === p.title)
                    if (same) return { content: JSON.stringify({ id: same.id, created: false }) }

                    const tags = [...(p.tags ?? []), p.behavior]
                    if (p.regression) tags.push("regression")
                    const body = {
                        title: p.title,
                        suite_id: p.suiteId,
                        description: p.description ?? "",
                        preconditions: p.preconditions ?? "",
                        priority: QASE_PRIORITY[p.priority],
                        type: QASE_TYPE[p.purpose] ?? 1,
                        behavior: QASE_BEHAVIOR[p.behavior],
                        is_flaky: 0,
                        automation: 0,
                        tags,
                        steps: p.steps.map((s, i) => ({ position: i + 1, action: s.action, expected_result: s.expected_result })),
                    }
                    const res = await request(`${q.baseUrl}/case/${p.projectCode}`, { method: "POST", headers: q.headers, body: JSON.stringify(body) }, context.signal, false)
                    return { content: JSON.stringify({ id: (res.result as Json)?.id, created: true }) }
                },
            })
        })
    },
})
