# Scentory QA Multi-Agent System

Мультиагентная QA-система в OpenCode. По странице требований в Confluence система проводит ревью требований, проектирует Story для Jira и тестовую модель для Qase, после подтверждения пользователя создает их и формирует итоговый отчет

Учебный проект: продукт Scentory (каталог ароматов, iOS, Android, Web) вымышленный, требования лежат в тестовом Confluence

## Архитектура

```
                        Пользователь
                             │
                    ┌────────▼────────┐
                    │ qa-orchestrator │  флоу, Quality Gates, подтверждения,
                    │    (primary)    │  трассируемость, summary
                    └───┬────┬────┬───┘
          ┌─────────────┘    │    └─────────────┐
┌─────────▼──────────┐ ┌─────▼──────────┐ ┌─────▼──────────┐
│requirement-reviewer│ │ task-designer  │ │ test-designer  │
│ requirement-review │ │  task-design   │ │  test-design   │
└─────────┬──────────┘ └─────┬──────────┘ └─────┬──────────┘
     Confluence (R)      Jira (R, create)   Qase (R, create)
     Jira (R)
```

| Агент | Скилл | Инструменты |
|---|---|---|
| qa-orchestrator | - | запуск сабагентов, артефакты |
| requirement-reviewer | requirement-review | confluence_get_page, confluence_get_children, jira_search_issues, webfetch гайдлайнов |
| task-designer | task-design | jira_search_issues, jira_create_story, jira_link_issues |
| test-designer | test-design | qase_search_suites, qase_search_cases, qase_create_suite, qase_create_case |

task-designer и test-designer независимы: оба работают только по результату ревью и запускаются параллельно. Связь Story и тест-кейсов строит оркестратор через REQ-ID в `traceability.json`

## Флоу

1. Ревью требований → Quality Gate: PASS, PASS WITH QUESTIONS или FAIL
2. Подтверждение решения пользователем
3. Драфт задач и драфт тестовой модели параллельно → Quality Gates
4. Подтверждение драфтов пользователем
5. Создание Story в Jira и кейсов в Qase → проверка полученных ID
6. Трассируемость REQ-ID → Jira ID → Qase ID
7. Итоговый отчет со статусом SUCCESS, PARTIAL, BLOCKED или FAILED

## Структура

```
AGENTS.md                         общие правила для всех агентов
opencode.json                     модель, права агентов
.opencode/agents/                 4 агента
.opencode/skills/                 3 скилла
.opencode/plugins/qa-tools.ts     Custom Tools: Confluence, Jira, Qase, validate_artifact
schemas/                          JSON Schema контракты артефактов
artifacts/<run_id>/               результаты запусков
docs/requirements/                исходные требования Scentory
docs/planted_defects.md           дефекты, заложенные в требования, для оценки ревью
```

## Модель

Все агенты: `openrouter/deepseek/deepseek-v4.1-flash` через OpenRouter. Модель дешевая и хорошо работает с tool calling. Модель агента меняется в поле `model` его файла в `.opencode/agents/`

## Артефакты и контракты

Агенты обмениваются JSON-артефактами по контрактам из `schemas/`. После каждого сохранения артефакт проверяется инструментом `validate_artifact`, а оркестратор проверяет Quality Gates по полям JSON, а не по тексту ответов сабагентов

| Артефакт | Схема | Producer |
|---|---|---|
| `00_requirements.json` | `requirements.schema.json` | requirement-reviewer |
| `01_requirement_review.json` | `requirement_review.schema.json` | requirement-reviewer |
| `02_jira_tasks.json` | `jira_tasks.schema.json` | task-designer |
| `03_test_model.json` | `test_model.schema.json` | test-designer |
| `traceability.json` | `traceability.schema.json` | qa-orchestrator |
| `state.json` | `state.schema.json` | qa-orchestrator |
| `blocker_report.md`, `summary.md` | - | отчеты для человека |

Описание Story в Jira собирает инструмент `jira_create_story` из полей артефакта, поэтому формат задач одинаковый в каждом запуске: Требования, Критерии приемки, Открытые вопросы

## Интеграции

Интеграции сделаны через Custom Tools на REST API, а не через MCP:
- набор операций ограничен по принципу Least Privilege: изменение и удаление в Jira и Qase не реализованы физически
- Idempotency встроена в инструменты: перед созданием Story, сьюта или кейса выполняется поиск по названию, повторный вызов вернет существующий ID
- write-запросы не повторяются автоматически, повторы только для чтения и только при временных ошибках

## Запуск

### 1. Требования
- Node.js 20+
- OpenCode: `npm install -g opencode-ai`
- аккаунты: OpenRouter, Atlassian Cloud (Jira + Confluence), Qase

### 2. Ключи
- OpenRouter: [openrouter.ai/keys](https://openrouter.ai/keys)
- Atlassian: [id.atlassian.com → Security → API tokens](https://id.atlassian.com/manage-profile/security/api-tokens)
- Qase: [app.qase.io/user/api/token](https://app.qase.io/user/api/token)

### 3. Настройка
```bash
git clone https://github.com/tamakarowa/QAI_Agent.git
cd QAI_Agent
cp .env.example .env        # заполнить ключи
cd .opencode && npm install && cd ..
```

### 4. Запуск в терминале IDEA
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

Оркестратор попросит подтверждение после ревью и перед созданием задач и кейсов. Для подтверждения нужен явный ответ "да"

### 5. Результат
- `artifacts/<run_id>/` - артефакты всех этапов и `summary.md`
- Story в Jira проекта SCEN
- сьюты и кейсы в Qase проекта SCEN

## Проверка качества ревью
В требования страницы "05. Мой шкаф" специально заложены 13 дефектов разной severity. Список в `docs/planted_defects.md`, сравнение с результатом агента в `artifacts/<run_id>/summary.md`

## Результаты прогонов

### Прогон 1: `artifacts/20261212-1200-524289/`
Страница "05. Мой шкаф", итоговый статус **PARTIAL**

| Этап | Результат |
|---|---|
| Ревью | 39 требований, решение FAIL: 2 Blocker по пейволу (App Store, Google Play), 7 Major, 8 Minor, 1 Info |
| Human-in-the-Loop | ответы Product Owner по блокерам добавили 6 требований, решение сменилось на PASS WITH QUESTIONS |
| В работу | 36 требований из 45, 9 Blocked ждут ответов на Major-вопросы |
| Jira | 19 Story SCEN-1 - SCEN-19, 15 линков |
| Qase | 9 сьютов, 76 кейсов: 52 позитивных, 11 негативных, 13 граничных |
| Ошибки Tool | нет |

Сверка ревью с `docs/planted_defects.md`: найдено 10 из 13 заложенных дефектов и 5 реальных пробелов сверх ключа. Не найдены противоречия с другими страницами продукта (лимит полок, условия триала) и закрытие экрана входа без авторизации

Выводы и изменения после прогона:
- ревьюер не читал обзор продукта: добавлено обязательное чтение связанных страниц и сверка лимитов и тарифов
- Story получились мелкими и с повторами: новый формат Story - текст требований, критерии приемки пунктами, открытые вопросы, декомпозиция по пользовательским сценариям
- мало негативных кейсов: минимум треть негативных и граничных, проверки сети и прерываний на ключевых экранах
- агент по умолчанию задается ключом `default_agent`

### Прогон 2: `artifacts/20261212-1430-524289/`
После правок по прогону 1: новый формат Story, чтение связанных страниц, требование к доле негативных кейсов. Итоговый статус **PARTIAL**

| Этап | Результат |
|---|---|
| Ревью | 39 требований, решение FAIL: 1 Blocker (пейвол), найдены противоречия с обзором продукта и страницей Premium |
| Human-in-the-Loop | ответы Product Owner по 3 замечаниям добавили 7 требований, решение PASS WITH QUESTIONS |
| Critic | на Quality Gate 2 оркестратор нашел непокрытое требование REQ-37 и перевел его в Blocked с записью в ревизии |
| В работу | 36 требований из 46, 10 Blocked |
| Jira | 10 Story, 6 линков |
| Qase | 9 сьютов, 80 кейсов: 50 позитивных, 22 негативных, 7 граничных, 1 usability |
| Ошибки Tool | нет |
| Стоимость | $0.24 |

| Метрика | Прогон 1 | Прогон 2 |
|---|---|---|
| Найдено заложенных дефектов | 10 из 13 | 13 из 13 |
| Story | 19 | 10 |
| Негативные и граничные кейсы | 31% | 36% |

Выводы и изменения после прогона 2:
- артефакты переведены с Markdown на JSON с контрактами и валидацией: прогоны 1 и 2 сохранены в Markdown, как были получены, прогон 3 выполнен на JSON
- описание Story собирает инструмент из полей артефакта
- критерии приемки не пишутся для поведения с открытым вопросом: в прогоне 2 агент один раз придумал ожидаемый результат для открытого вопроса RR-09
- инструменты Confluence возвращают ссылки на страницы: в прогоне 2 у связанных страниц не было адресов

### Прогон 3: `artifacts/20261212-1600-524289/`
Первый прогон на JSON-артефактах с контрактами. Итоговый статус **PARTIAL**

| Этап | Результат |
|---|---|
| Ревью | 39 требований, решение FAIL: 1 Blocker (пейвол), противоречия с обзором продукта и страницей Premium найдены |
| Human-in-the-Loop | ответы Product Owner добавили 9 требований REQ-40 - REQ-48, решение PASS WITH QUESTIONS |
| Продолжение после сбоя | после исправления инструмента и перезапуска OpenCode оркестратор продолжил флоу с этапа 2 по `state.json` |
| В работу | 39 требований из 48, 9 Blocked |
| Jira | 9 Story SCEN-30 - SCEN-38 |
| Qase | 10 сьютов, 76 кейсов: 48 позитивных, 16 негативных, 12 граничных (37%) |
| Валидация | все JSON-артефакты соответствуют контрактам |
| Ошибки Tool | нет |

Найдено и исправлено в ходе прогона:
- `validate_artifact` искал файлы относительно рабочей папки процесса OpenCode, а не проекта: пути теперь считаются от расположения плагина. До исправления оркестратор проверял артефакты по схеме вручную и записал ограничение в `state.json`
- ответы Product Owner записывались только как закрытие замечаний и не попадали в требования: в инструкции ревьюера закреплено правило добавлять их отдельными требованиями

Изменения после прогона 3, по ревью Story SCEN-38. В прогонах не проверялись, задачи SCEN-30 - SCEN-38 созданы по предыдущим правилам:
- требования переносятся в Story 1 в 1, без пересказа и префиксов модуля
- Story разделяет блоки "Требования из Confluence" и "Решения Product Owner" с номером замечания
- у каждого критерия приемки обязательна ссылка на требования, из которых он следует: критерий без основания не проходит валидацию
- критерии не повторяют требования, для поведения с открытым замечанием критерий не пишется
- один экран = одна Story со всеми элементами, логика за экраном отдельной Story
- в Story попадают только открытые вопросы по ее требованиям

| Метрика | Прогон 1 | Прогон 2 | Прогон 3 |
|---|---|---|---|
| Формат артефактов | Markdown | Markdown | JSON + Schema |
| Найдено заложенных дефектов | 10 из 13 | 13 из 13 | 13 из 13 |
| Story | 19 | 10 | 9 |
| Негативные и граничные кейсы | 31% | 36% | 37% |

## Troubleshooting
| Проблема | Решение |
|---|---|
| `Не задана переменная окружения` | выполнить `set -a && source .env && set +a` в том же терминале перед `opencode` |
| `Cannot find module @opencode/plugin` | `cd .opencode && npm install` |
| инструмент заблокирован правами | проверить имя инструмента в `permissions` агента в `opencode.json` |
| 401 от Atlassian | email и API token от того же аккаунта, что и сайт в ATLASSIAN_URL |
| 404 от Jira при создании | в проекте нет типа Story или неверный ключ проекта |
