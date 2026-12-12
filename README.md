# Scentory QA Multi-Agent System

Мультиагентная QA-система в OpenCode. По странице требований в Confluence система проводит ревью требований, проектирует Story для Jira и тестовую модель для Qase, после подтверждения пользователя создает их и формирует итоговый отчет

Учебный проект: продукт Scentory (каталог ароматов: iOS, Android, Web) вымышленный, требования лежат в тестовом Confluence

## Архитектура

```
                        Пользователь
                             │
                    ┌────────▼────────┐
                    │ qa-orchestrator │  флоу, Quality Gates, подтверждения,
                    │    (primary)    │  трассируемость, итоговый отчет
                    └───┬────┬────┬───┘
          ┌─────────────┘    │    └─────────────┐
┌─────────▼──────────┐ ┌─────▼──────────┐ ┌─────▼──────────┐
│requirement-reviewer│ │ task-designer  │ │ test-designer  │
│ requirement-review │ │  task-design   │ │  test-design   │
└─────────┬──────────┘ └─────┬──────────┘ └─────┬──────────┘
     Confluence (R)      Jira (R, create)   Qase (R, create)
     Jira (R)
```

| Агент | Режим | Скилл | Инструменты |
|---|---|---|---|
| qa-orchestrator | primary | - | запуск сабагентов, артефакты, validate_artifact |
| requirement-reviewer | subagent | requirement-review | confluence_get_page, confluence_get_children, jira_search_issues, webfetch гайдлайнов |
| task-designer | subagent | task-design | jira_search_issues, jira_create_story, jira_link_issues |
| test-designer | subagent | test-design | qase_search_suites, qase_search_cases, qase_create_suite, qase_create_case |

Общие правила всех агентов (Scope, Constraints, Human-in-the-Loop, Idempotency, Partial Failure, итоговые статусы) находятся в `AGENTS.md`. В файлах агентов описаны роль и флоу, в скиллах только профессиональная методика

task-designer и test-designer независимы: оба работают только по результату ревью и запускаются параллельно. Связь Story и тест-кейсов строит оркестратор через REQ-ID в `traceability.json`

## Флоу

1. Ревью требований: полнота, неоднозначности, противоречия внутри фичи и с другими страницами продукта, конфликты с существующим функционалом, гайдлайны App Store, Google Play и Google Ads
2. Quality Gate ревью: PASS, PASS WITH QUESTIONS или FAIL. При FAIL флоу останавливается и формирует `blocker_report.md`
3. Подтверждение пользователя. Ответы Product Owner превращаются в новые требования, ревью пересматривается
4. Драфт Story и драфт тестовой модели параллельно, Quality Gates по каждому
5. Подтверждение драфтов пользователем: нужен явный ответ "да"
6. Создание Story в Jira и сьютов и кейсов в Qase, проверка полученных ID
7. Трассируемость REQ-ID → Jira → Qase
8. Итоговый отчет со статусом SUCCESS, PARTIAL, BLOCKED или FAILED

Состояние флоу хранится в `state.json`: после сбоя или перезапуска оркестратор продолжает с точки остановки

## Артефакты и контракты

Агенты обмениваются JSON-артефактами по контрактам из `schemas/`. После каждого сохранения артефакт проверяется инструментом `validate_artifact`. Оркестратор проверяет Quality Gates по полям JSON, а не по тексту ответов сабагентов

| Артефакт | Схема | Producer |
|---|---|---|
| `00_requirements.json` | `requirements.schema.json` | requirement-reviewer |
| `01_requirement_review.json` | `requirement_review.schema.json` | requirement-reviewer |
| `02_jira_tasks.json` | `jira_tasks.schema.json` | task-designer |
| `03_test_model.json` | `test_model.schema.json` | test-designer |
| `traceability.json` | `traceability.schema.json` | qa-orchestrator |
| `state.json` | `state.schema.json` | qa-orchestrator |
| `blocker_report.md`, `summary.md` | - | отчеты для человека |

## Формат Story в Jira

Описание Story собирает инструмент `jira_create_story` из полей артефакта, поэтому формат одинаковый в каждом запуске:

```
**Требования из Confluence** (ссылка на раздел):
- текст требования 1 в 1 (REQ-30)

**Решения Product Owner:**
- ответ Product Owner (REQ-41, RR-02)

**Критерии приемки:**
- проверяемый результат сверх формулировки требований

**Открытые вопросы:**
- вопрос по требованиям этой Story (RR-08)
```

- один экран или сценарий = одна Story, логика за экраном (покупка, биллинг) отдельной Story
- у каждого критерия приемки обязательна ссылка на требования, из которых он следует
- критерии не повторяют требования и не описывают поведение с открытым вопросом

## Интеграции

Интеграции сделаны через Custom Tools на REST API (`.opencode/plugins/qa-tools.ts`):
- Least Privilege: агенту доступно только чтение Confluence и поиск и создание в Jira и Qase. Изменение и удаление не реализованы
- права каждого агента ограничены в `opencode.json`: ревьюер только читает, task-designer работает только с Jira, test-designer только с Qase
- Idempotency: перед созданием Story, сьюта или кейса инструмент ищет сущность с тем же названием и при совпадении возвращает существующий ID
- повторы только при временных ошибках (408, 429, 5xx) и только для чтения. Write-запросы не повторяются автоматически
- секреты только в `.env`, в инструкциях и конфиге их нет

## Модель

Все агенты: `openrouter/deepseek/deepseek-v4.1-flash` через OpenRouter. Модель дешевая и хорошо работает с tool calling. Модель агента меняется в поле `model` его файла в `.opencode/agents/`

## Структура

```
AGENTS.md                         общие правила для всех агентов
opencode.json                     модель по умолчанию, агент по умолчанию, права агентов
.opencode/agents/                 4 агента
.opencode/skills/                 3 скилла
.opencode/plugins/qa-tools.ts     Custom Tools: Confluence, Jira, Qase, validate_artifact
schemas/                          JSON Schema контракты артефактов
artifacts/<run_id>/               результаты запусков
docs/requirements/                исходные требования Scentory
docs/planted_defects.md           дефекты, заложенные в требования, для оценки ревью
```

## Запуск

### 1. Требования
- OpenCode: [opencode.ai](https://opencode.ai)
- аккаунты: OpenRouter, Atlassian Cloud (Jira и Confluence на одном сайте), Qase
- в проекте Jira должен быть тип задач Story

### 2. Ключи
- OpenRouter: [openrouter.ai/keys](https://openrouter.ai/keys)
- Atlassian: [id.atlassian.com → Security → API tokens](https://id.atlassian.com/manage-profile/security/api-tokens)
- Qase: [app.qase.io/user/api/token](https://app.qase.io/user/api/token)

### 3. Настройка
```bash
git clone https://github.com/tamakarowa/QAI_Agent.git
cd QAI_Agent
cp .env.example .env
```
Заполнить в `.env`: `OPENROUTER_API_KEY`, `ATLASSIAN_URL`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, `QASE_API_TOKEN`

### 4. Запуск
Из корня проекта:
```bash
set -a && source .env && set +a
opencode
```

Агент по умолчанию `qa-orchestrator`. Запрос:
```
Запусти QA-флоу:
confluence_page_id: 524289
jira_project_key: SCEN
qase_project_code: SCEN
platforms: iOS, Android, Web
```

Оркестратор попросит подтверждение после ревью и перед созданием задач и кейсов

### 5. Результат
- `artifacts/<run_id>/`: JSON-артефакты этапов, `summary.md`, при блокерах `blocker_report.md`
- Story в проекте Jira
- сьюты и кейсы в проекте Qase

## Результаты выполнения

Запуск `artifacts/20261212-1600-524289/` по странице "05. Мой шкаф". Итоговый статус **PARTIAL**: часть требований ждет ответов Product Owner

| Этап | Результат |
|---|---|
| Ревью | 39 требований, решение FAIL: 1 Blocker (пейвол без условий подписки по гайдлайнам App Store и Google Play), найдены противоречия с обзором продукта и страницей Premium |
| Human-in-the-Loop | ответы Product Owner добавили 9 требований, решение PASS WITH QUESTIONS |
| В работу | 39 требований из 48, 9 Blocked до ответов на открытые вопросы |
| Jira | 9 Story, SCEN-30 - SCEN-38 |
| Qase | 10 сьютов, 76 кейсов: 48 позитивных, 16 негативных, 12 граничных |
| Валидация | все JSON-артефакты соответствуют контрактам |
| Ошибки Tool | нет |

Качество ревью проверено по ключу `docs/planted_defects.md`: в требования страницы заложено 13 дефектов разной severity, агент нашел все 13

## Troubleshooting
| Проблема | Решение |
|---|---|
| `Не задана переменная окружения` | выполнить `set -a && source .env && set +a` в том же терминале перед `opencode` |
| `Cannot find module @opencode/plugin` | установить зависимости в `.opencode`: `npm install` |
| инструмент заблокирован правами | проверить имя инструмента в `permissions` агента в `opencode.json` |
| 401 от Atlassian | email и API token от того же аккаунта, что и сайт в `ATLASSIAN_URL` |
| 404 от Jira при создании | в проекте нет типа Story или неверный ключ проекта |
| стартует агент Build | в `opencode.json` должен быть `"default_agent": "qa-orchestrator"` |
