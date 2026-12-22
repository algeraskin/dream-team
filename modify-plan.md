# План миграции `dream-team` на OpenCode V2

Дата составления: 2026-12-22.
Основание: аудит совместимости (opencode.json, 12 агентов, 4 команды, 10 скиллов, 2 плагина, deploy.sh) с документацией V2 (docs/config, docs/agents, docs/tools, docs/migrate-v1, docs/build/plugins, схема https://opencode.ai/config.json).

Оценка объёма: плагины ~70% работы, остальное — механические правки.

---

## Фаза 0. Разведка и каркас плагинов (низкий риск, сначала) — ✅ ВЫПОЛНЕНА (2026-12-22)

1. Проверить загрузку одиночных `.js`-файлов в V2 (открытый вопрос аудита). Документация гарантирует только каталоги. Сразу делаем правильную структуру:

   ```
   .opencode/plugins/team-tokens/index.js
   .opencode/plugins/team-compact/index.js
   ```

   Старые `.js`-файлы удалить, чтобы V1-код не поднимал warning'и.

2. **team-tokens** почти готов: default export `{ id, setup }` уже корректен. Переложить в каталог, сверить payload'ы событий `session.step.ended/failed` с тем, что плагин читает (поля токенов в аудите не сверялись); при расхождении поправить чтение полей.

3. **Обновить `deploy.sh`**: пути плагинов (файл → каталог), убрать требование «opencode ≥ 1.19.4», добавить проверку версии V2. Регенерировать дескрипторы `./build-deploy.sh RU EN`.

## Фаза 1. Переписать team-compact на V2 API (критический путь, ~80% работы) — ✅ ВЫПОЛНЕНА (2026-12-22)

Новая структура — `export default Plugin.define({ id: "team-compact", setup(ctx) })`.

| Механика V1 | Замена на V2 |
|---|---|
| Named export `TeamCompact`, хук `tool` | `ctx.tool.transform((editor) => editor.add({ name: "team_checkpoint", input: {...}, options: { namespace: "team" }, execute }))` — собственный инструмент, как и было |
| `event: message.updated` для context guard | `ctx.event.subscribe({ types: ["session.step.started", "session.step.ended", "session.step.failed"] })` |
| `experimental.session.compacting` (инъекция снапшота state.json) | `ctx.session.hook("compaction", (event) => {...})` — дополнить `event.messages` текстом снапшота перед суммаризацией |
| `client.session.summarize({providerID, modelID, auto})` | `ctx.session.compact({ sessionID, delivery: "queue" })` — V2 не принимает `providerID/modelID/auto`; компакция выполняется на ближайшей границе шага |
| `client.provider.list` (лимит контекста) | `ctx.model.list()` / `ctx.model.get(...)` из plugin-контекста |
| `client.session.messages` | `ctx.session.context({ sessionID })` |
| Планирование на `session.idle` | Оставить: подписка `ctx.event.subscribe({ types: ["session.idle"] })` + маркер `.compact-pending.json` (файловая логика переносится как есть) |

Изменения семантики, которые надо решить при переписывании:

- **`after_compaction_auto`**: в V1 `auto=true` продолжал конвейер сам; в V2 `compact()` не принимает `auto` — продолжение нужно форсировать через `ctx.session.prompt/synthetic` после `session.compaction.ended`, либо переопределить смысл флага.
- **context guard субагентов**: порог заполнения контекста теперь считается по `session.step.ended` + лимит из `ctx.model`; throttling по `min_interval_min` переносится без изменений.
- **Снапшот state.json**: в compaction-хуке читать `state.json` активного проекта и вставлять в `event.messages`; V2 не даёт вмешаться в готовую сводку кроме поля `result` (тогда плагин пишет компакцию сам — запасной вариант).

## Фаза 2. Агенты: фронтматтер → V2 `permissions` — ✅ ВЫПОЛНЕНА (2026-12-22)

Ключевой факт V2: **файл, содержащий `permissions`, читается как V2, и V1-поля в нём молча игнорируются** — поэтому переводим все 12 файлов целиком и одновременно, а не частично.

Для каждого `.opencode/agent/<роль>.md`:

- блок `tools:` → массив `permissions` (последнее совпадение выигрывает):

  ```yaml
  permissions:
    - { action: "*",        resource: "*",        effect: allow }
    - { action: subagent,   resource: "*",        effect: deny }   # у субагентов
    - { action: question,   resource: "*",        effect: deny }   # у субагентов
    - { action: shell,      resource: "git *",    effect: allow }  # пример роле-специфичного
  ```

- замены в матрицах: `task` → `subagent`, `bash` → `shell`;
- `todowrite`/`todoread` — удалить из матриц (в V2 их нет без `experimental.todo: true`; вопрос — включать ли эксперимент, см. Фазу 4);
- `list`, `lsp` — удалить (в V2 не существуют);
- wildcard MCP-ключи (`"context7_*": true/false`) → разрешения по действиям `<server>_<tool>` / `execute` (см. Фазу 4);
- `team_checkpoint` принадлежит только team-lead — теперь это custom tool от плагина, ограничивается через `permissions` (эффективное имя сверить после реализации Фазы 1).

Нюанс с Code Mode: запрет `"context7_*": false` в V2 не закрывает доступ — MCP-инструменты доступны через `execute`. Решение:

- **(а) выбрано** в deploy.sh писать MCP-серверам `codemode: false` — тогда инструменты доступны напрямую и матрица `context7_*` снова работает буквально;
- (б) запасное: оставить codemode и управлять правилами `action: execute` / policies `tool.use` — грубее, теряется гранулярность.

## Итоги Фазы 2 (2026-12-22)

Все 12 файлов `.opencode/agent/<роль>.md` (RU + EN, 24 файла) переведены на V2 `permissions` целиком: блок `tools:` удалён, вместо него — упорядоченный список `permissions`. Файлы стали V2-читаемыми (маркер `permissions`); тела агентов не менялись (упоминания `task`/`bash` в текстах — Фаза 3).

Формат правила (компактный YAML flow, один deny на строку):

```yaml
permissions:
  - { action: webfetch, resource: "*", effect: deny }
  - { action: context7_*, resource: "*", effect: deny }
  ...
```

Ключевые решения (отклонения от чернового примера плана — осознанные):

- **Только deny-правила, без явных allow**. У каждого агента в V2 есть базовая политика `[{"*": allow}, {read .env: ask}, {read .env.*: ask}, {read .env.example: allow}]`; правила агента дописываются после неё и «последний матч выигрывает». Поэтому: V1 `true` → правила не нужны (default allow), V1 `false` → `{action, "*", deny}`. Явный `{*, *, allow}` или `{read, *, allow}` **запрещён** — он перезатёр бы встроенную защиту `.env → ask`; явные allow на `shell`/`webfetch` тоже не добавлялись, чтобы не глушить будущие глобальные ограничения пользователя.
- **Мэппинг действий**: `bash` → `shell`; `task` → `subagent`; `write`/`patch` → `edit` (одно действие, правил не требует); `list`/`lsp` удалены (в V2 не существуют); `todowrite`/`todoread` удалены (в V2 не существуют без `experimental.todo` — решение в Фазе 4); `websearch` нигде не запрещён (в V1 не был выключен — семантика сохранена); MCP-запреты — `{action: "context7_*"/"fetch_*"/"ddg-search_*", resource: "*", effect: deny}` (wildcard по действию поддерживается, дефис в `ddg-search_*` сохраняется).
- **`team_checkpoint`, `question`, `subagent` — deny у всех 11 субагентов**: первые два — по чартеру §4 (в V1 `team_checkpoint` у субагентов не был выключен явно — работал только guard внутри тула; теперь защита двухуровневая: permissions + проверка `agent` в execute), `subagent` — запрет вложенного делегирования (аналог V1 `task: false`).
- **Поле `name:` удалено из всех фронтматтеров**: реальный OpenCode 2.3.2 пишет `WARN "ignored unsupported agent fields" fields=["name"]` для markdown-агентов (в отличие от docs); ID и так выводится из имени файла и совпадал с `name`. Убрал шум, поведение не изменилось (проверено: 12/12 агентов зарегистрированы, `default_agent: team-lead` работает).
- **deploy.sh: обновлена верификация** (вынесено из Фазы 4, т.к. проверка была завязана на V1-формат): вместо `grep "team_checkpoint: true"` — проверка, что у team-lead нет deny-правила на `team_checkpoint`, + новая проверка, что каждый субагент запрещает `question`/`subagent`/`team_checkpoint`.
- **Гранулярность MCP**: deny `context7_*` и т.п. работают буквально только при прямых вызовах; пока Code Mode включён (дефолт V2), вложенные тулы «enforce their rules» по словам docs, но для буквальной гранулярности в Фазе 4 deploy.sh запишет `codemode: false` каждому MCP-серверу.

Проверки:

- `bash -n` обоих deploy.sh; `./build-deploy.sh RU EN` перегенерировал payload'ы (агентские файлы и deploy-верификация); полная установка RU и EN: `exit=0`, Verification 12/12 · 4/4 · 10/10 · 2/2, новые строки `team-lead team_checkpoint: allowed` и `subagent permissions matrix: denied`; payload'ы побайтно сверены с канонами (identical, обе локали).
- **Живая проверка в реальном OpenCode V2 (v2.3.2)**: `opencode serve` на тестовой установке — в логе **ни одного** warning/error (кроме FSEvents-шума песочницы); `/api/agent` возвращает все 12 агентов команды + 7 встроенных; permissions применяются ровно как задумано (базовая политика + наши deny поверх, «последний матч выигрывает») — проверено по API для `team-lead`/`analyst`/`backend-dev`.
- Команды (`.opencode/command/*.md`) и скиллы — уже V2-совместимы (`description` + `agent`, V1-полей нет); правок не требуют.
- Изменения не закоммичены.

## Фаза 3. Чартер и промпты — ✅ ВЫПОЛНЕНА (2026-12-22)

- **`AGENTS.md`**: §4 — заменить «`tools:` — единственный источник истины» на `permissions` (и запрет дублирования в opencode.json остаётся); §3 п.4 — «делегирует через `subagent`»; §14 — `bash` → `shell` в тексте про обход матрицы.
- **`team-lead.md`**: все упоминания инструмента `task` → `subagent`; **переписать раздел про механику делегирования** — в V2 субагент всегда фоновый, результат приходит `<subagent>`-сообщением; синхронный сценарий «диспетчеризация → ожидание вердикта» сохраняется семантически, но дайджесты `[DISPATCH]/[RESULT]` и порядок шагов пайплайна описать под новую механику (параллелизм ≤3 даже упрощается).
- **Файлы субагентов** (`REPLY CONTRACT` и упоминания `task`/`bash`) — точечные правки.
- **`.opencode/command/*.md`** — заменить упоминания `task`/`bash`/компакции.
- **Новое в Фазе 1 (учесть в Phase 3)**: плагин team-compact после компакции контрольной точки (при `after_compaction_auto`) ставит в очередь сессии team-lead'а промпт `[AUTO-CONTINUE]` (metadata `source: team-compact, kind: auto_continue`) — описать этот дайджест в team-lead.md (§ уведомления о запусках) и в readme.txt (раздел «Компакция»), чтобы lead не воспринимал его как сообщение заказчика. Также обновить список событий `compaction.log` в agent-team-spec.md §3.5 (добавлены `compaction_failed`, `auto_continue_queued`, `auto_continue_failed`).
- **`readme.txt`**: раздел «Компакция» (политика plugin/prompt, ctrl+x c), механика субагентов, требования к версии opencode.

## Итоги Фазы 3 (2026-12-22)

Все тексты (чартер, промпты, спецификация, readme, команды) приведены под механику V2: делегирование через фоновый `subagent`, матрица на `permissions`, действие `shell` вместо `bash`. Механика подтверждена по docs/tools: вызов `subagent` немедленно возвращает `sessionID`, ответ приходит `<subagent>`-сообщением (и повторно после каждой новой порции работы); повторный вызов с тем же `sessionID` продолжает ту же дочернюю сессию; глубина вложенности по умолчанию 1.

Правки по файлам (каждая — синхронно в RU и EN):

- **AGENTS.md**: §3 п.4 — делегирование через `subagent` (`agent` = имя агента) с описанием фонового вызова и `<subagent>`-сообщения; §4 — «Список `permissions` … — единственный источник истины», матрица выражает запреты поверх базовой политики V2, у субагентов запрещены `question`/`team_checkpoint`/`subagent`, `shell` ограничен ролью; §14 — то же про `permissions`, обход матрицы — через `shell`/`curl`/`wget`; §15.1 — бриф передаётся в промпте вызова `subagent`.
- **team-lead.md**: новый раздел «Механика делегирования (subagent)» — фоновый вызов, фиксация `sessionID` в `state.json → tasks[].note`, продолжение той же дочерней сессии через тот же `sessionID`, обработка `<subagent>`-ответов по мере поступления, запрет вложенного делегирования (глубина V2 = 1), параллельная группа ≤3 вызовов за ход. «Уведомления о запусках» переписаны: `[DISPATCH]` перед вызовом `subagent` (для параллельной группы — один блок со строкой на задачу), `[RESULT]` после обработки соответствующего `<subagent>`-сообщения; добавлен дайджест `[AUTO-CONTINUE]` (начинается с `[AUTO-CONTINUE] phase=... step=...`, metadata `source: team-compact, kind: auto_continue`) — системный сигнал продолжения конвейера, не сообщение заказчика. Протокол сбоя субагента: «таймаут без ответа» → «`<subagent>`-сообщение не приходит или дочерняя сессия завершилась без валидного ответа». П.4 контрольных точек: при `after_compaction_auto: true` продолжение приходит промптом `[AUTO-CONTINUE] …` от плагина. `bash` → `shell` в обязанностях.
- **Файлы субагентов**: точечные правки `bash` → `shell` (code-reviewer — 2 места, security — 1, обе локали). Остальные упоминания `task` в телах — это поле `structured_output`, ID задач и пути `task-T<N>` — не трогались. Упоминаний `list`/`lsp`/`todowrite` в телах агентов не было.
- **Команды**: team-setup — `opencode models` «через shell» (RU+EN); остальные команды чисты (упоминания компакции уже соответствуют V2-механике).
- **readme.txt**: добавлен блок «Делегирование (субагенты)» перед `settings.launch_mode` — фоновый запуск, `<subagent>`-сообщение, запрет вложенного делегирования; `settings.after_compaction_auto` дополнен описанием дайджеста `[AUTO-CONTINUE]` (RU+EN). Таблицы матрицы инструментов в readme не было — править было нечего.
- **agent-team-spec.md**: §1 правила взаимодействия п.4 — `subagent` с механикой фонового вызова; §2.1 — заголовок и таблица матрицы переписаны под V2 `permissions` (deny-колонка с точными действиями: `shell`, `subagent`, `question`, `team_checkpoint`, `webfetch`, `context7_*`/`fetch_*`/`ddg-search_*`; `task`/`todowrite`/`todoread`/`list`/`lsp` убраны; примечание 1 — V2 `edit` покрывает `write`/`edit`/`patch`; примечание 3 — deny-триада субагентов; примечание 5 — wildcard по действию); §2.2 — `task → role` → `subagent → role`; §3.5 — описание plugin-политики дополнено промптом `[AUTO-CONTINUE]`; список событий `compaction.log` дополнен `compaction_failed`, `auto_continue_queued`, `auto_continue_failed` (в §3.5-дереве и в §5.21); §5.21 — summarize-API → `ctx.session.compact` (V2 выполняет на границе шага), хук `experimental.session.compacting` → compaction-хук плагина, строка про модель компакции заменена на «модель выбирает OpenCode V2»; §5.22 — обход матрицы через `shell`; §5.23 — `message.updated` → `session.step.ended`/`failed`, лимит через `ctx.model.get(...).limit.context`, компакция через `ctx.session.compact` с самопродолжением цикла субагента (без `auto: true`); §5.3 и «Критичные правила» (пп. 1, 4, 16, 75) — синхронизированы; §6.4 — `subagent` с фоновым вызовом, `[AUTO-CONTINUE]` описан.
- Скиллы (10 × RU/EN) — упоминаний `task`-инструмента/`bash`/`lsp`/`list` не обнаружено; правок не требуют.

Проверки:

- `./build-deploy.sh RU EN` перегенерировал payload'ы; `bash -n` обоих deploy.sh — OK.
- Полная установка обеих локалей: `exit=0`, Verification 12/12 · 4/4 · 10/10 · 2/2; payload'ы побайтно сверены с канонами (AGENTS.md, agent-team-spec.md, агенты, команды — identical; readme.txt в payload не входит — это документация репозитория, так задумано).
- **Живая проверка в реальном OpenCode V2 (v2.3.2)**: `opencode serve` на тестовой установке — в логе ни одного warning/error (кроме FSEvents-шума песочницы); все 12 агентов команды загружаются; правки текстов не влияют на загрузку (ожидаемо, но подтверждено).
- Изменения не закоммичены.

## Фаза 4. Конфиг и деплой-скрипт — ✅ ВЫПОЛНЕНА (2026-12-22)

- **`opencode.json`**: остаётся валидным; опционально добавить `"experimental": {"todo": true}` (если тудушки нужны) и блок `compaction` (нативная автокомпакция как страховка, если плагин не загрузился).
- **`deploy.sh`**:
  - писать `codemode: false` в каждый `mcp.servers.*` (решение 2а из Фазы 2);
  - версии/проверки под V2;
  - перегенерация payload'ов: `./build-deploy.sh RU EN` после всех правок — зеркальная синхронизация RU/EN.

## Итоги Фазы 4 (2026-12-22)

Решения заказчика: `experimental.todo` — **не включать** (тудушки дублируют state.json/tasks[] и structured_output); `experimental.subagent_depth: 1` — **зафиксировать**; `compaction: {auto: true}` — **добавить**.

Найдена и исправлена фактическая ошибка Фазы 3: в V2 `subagent_depth` по умолчанию **2** («a subagent can start its own subagents» — docs/experimental), а не 1, как было записано в текстах. Вложенное делегирование у команды всё равно исключено (deny `subagent` у всех субагентов), но утверждение о дефолте исправлено.

Правки:

- **`RU/opencode.json` + `EN/opencode.json`** (идентичны): добавлены `"compaction": {"auto": true}` (нативная автокомпакция — страховка при незагрузившемся плагине; дефолт V2 и так true, зафиксировано явно) и `"experimental": {"subagent_depth": 1}` (вложенное делегирование запрещено на уровне рантайма, а не только deny-правилом). `experimental.todo` не добавлен.
- **`deploy.sh`** (кодовые части синхронны, RU=EN):
  - python-merge пишет `codemode: false` в каждый добавляемый team-MCP-сервер (context7/fetch/ddg-search) и **исправляет** уже существующие записи с теми же именами (`<server>.codemode = false` в списке изменений) — иначе deny `context7_*`/`fetch_*`/`ddg-search_*` не буквальны из-за Code Mode (решение 2а);
  - merge фиксирует инварианты `experimental.subagent_depth = 1` (всегда) и `compaction.auto = true` (только при отсутствии ключа — пользовательский явный `false` не перетирается);
  - verify-секция: проверка MCP дополнена контролем `codemode: false` у team-серверов (`die` при нарушении);
  - сообщения (MERGE, dry-run, fallback-подсказка, Next steps) дополнены упоминанием codemode/инвариантов.
- **Исправление текстов Фазы 3** (RU+EN): `team-lead.md` — «глубина вложенности V2 равна 1» → «`opencode.json` фиксирует `experimental.subagent_depth: 1` (дефолт V2 — 2)»; `agent-team-spec.md` §2.1 примечание 3 дополнено той же страховкой.
- **`readme.txt`** (RU+EN): в описании deploy.sh — фиксация инвариантов subagent_depth/compaction; в секции MCP — новый пункт 6 про `codemode: false` и буквальность deny-правил матрицы.

Проверки:

- `./build-deploy.sh RU EN` перегенерировал payload'ы; `bash -n` OK; кодовые части RU/EN идентичны; оба `opencode.json` — валидный JSON.
- Установка обеих локалей **с MCP** (uvx доступен): `exit=0`, Verification 12/12 · 4/4 · 10/10 · 2/2; в целевом opencode.json все три сервера с `codemode: false`, инварианты на месте.
- До-миграция существующего конфига (V2-файл без инвариантов, с голым context7, с собственным AGENTS.md → чартер стал AGENTS-team.md): merge добавил `compaction.auto`, `experimental.subagent_depth`, исправил `context7.codemode`, добавил fetch/ddg-search; повторный запуск — «already up to date» (идемпотентно).
- **Живая проверка в OpenCode V2 (v2.3.2)**: `opencode serve` на установке с MCP — конфиг с `codemode: false` / `experimental.subagent_depth: 1` / `compaction` принят **без единого warning'а о схеме или неизвестных полях** (в JSON-схеме config.json поля `codemode` сейчас нет, но рантайм V2 его принимает; docs/mcp-servers — источник истины); 12/12 агентов загрузились. context7 «failed» и fetch/ddg-search «pending» — сеть песочницы (прокси запрещает туннель; uvx качает пакеты), не проблема конфига.
- Изменения не закоммичены.

## Фаза 5. Приёмочная проверка

1. Запустить `opencode` в `RU/`: лог (`role=server`) без warning о V1-фронтматтере; `/api/plugin` показывает `team-tokens` и `team-compact`.
2. `/team-setup` тестового проекта → team-lead корректно делегирует через `subagent`, ответ приходит `<subagent>`-сообщением.
3. Прогнать короткий инкремент: контрольная точка `team_checkpoint` создаётся, компакция стартует на `session.idle`, в сводку попал снапшот state.json, `tokens.log` пишется, `/team-tokens-used` показывает статистику.
4. Проверить least-privilege: у субагента недоступны `question` и `subagent`; попытка MCP-вызова у роли без него — блокируется.

---

## Риски

- **Compaction-хук и `result`** — запасной путь «плагин сам пишет компакцию» самый трудоёмкий; надеемся на дополнение `event.messages`.
- **Поля токенов в step-событиях** — сверить фактический payload, возможно вторая итерация по team-tokens.
- **Фоновые субагенты** меняют хронометраж пайплайна — прогнать `full-project` сценарий на тестовом ТЗ до боевого использования.

---

## Итоги Фазы 0 (2026-12-22)

- Оба плагина (RU и EN) перенесены в каталоговую форму `.opencode/plugins/<name>/index.js` (`git mv`, история сохранена).
- `deploy.sh` обеих локалей: `PLUGINS`/`TEAM_FILES`/строки `write_file` ведут на новые пути; маркеры payload'ов переименованы (`DEPLOY_EOF_.opencode_plugins_<name>_index.js`); payload'ы перегенерированы `./build-deploy.sh RU EN` и сверены с канонами (identical).
- Требование «opencode >= 1.19.4» убрано из `deploy.sh` (Requirements и Next steps) и из `readme.txt` обеих локалей; заменено на «OpenCode V2».
- Бонус-фикс: определение версии opencode в `deploy.sh` падало под `set -e`, если `opencode --version` завершался ошибкой (случилось в песочнице). Теперь отказобезопасно: при неудаче версии используется V2-формат MCP (дефолт).
- Payload'ы событий team-tokens сверены с OpenAPI V2 — все поля совпадают, правки кода не нужны:
  - `session.created`: `data.agent`, `data.model` (`Model.Ref {id, providerID, variant}`) ✅
  - `session.agent.selected`: `data.agent` ✅; `session.model.selected`: `data.model` ✅
  - `session.step.started`: `data.agent`, `data.model` ✅
  - `session.step.ended`/`failed`: `data.sessionID`, `data.assistantMessageID`, `data.tokens` (`TokenUsage.Info {input, output, reasoning, cache.read/write}`) ✅, `data.cost` (`Money.USD` = number) ✅, `event.id` ✅, `event.metadata?.task` (generic object, null-safe) ✅
- Проверено: `bash -n` обоих `deploy.sh`, `node --check` обоих `index.js`, полная установка в песочницу (`exit=0`, Verification: 12/12 агентов, 4/4 команд, 10/10 скиллов, 2/2 плагинов, syntax OK).
- Изменения не закоммичены (рабочее дерево ждёт решения пользователя).

## Итоги Фазы 1 (2026-12-22)

`RU/.opencode/plugins/team-compact/index.js` (и EN-зеркало, файлы байт-в-байт идентичны) переписан на V2 API; V1-экспорт убран намеренно (V1-реализации в V2 не запускаются, требование к рантайму — OpenCode V2).

Реестр «V1 → V2» (по фактам, сверено с docs/build/plugins/server, docs/build/plugins/migrate-v1 и типами `@opencode/plugin@2.6.6`):

| V1 | V2-реализация |
|---|---|
| Named export `TeamCompact`, хук `tool` | default export `{ id: "team-compact", setup(ctx) }`; `ctx.tool.transform((editor) => editor.add({ name: "team_checkpoint", input: <JSON Schema>, execute }))` — **без namespace**, эффективное имя инструмента остаётся `team_checkpoint` (отклонение от черновой таблицы плана: namespace `team` дал бы `team_team_checkpoint`) |
| execute возвращает строку | возвращает `{ content: string }` (Tool.Result) |
| `event: message.updated` для context guard | подписка `ctx.event.subscribe({ types: [...] })` на `session.step.started/ended/failed` + `session.created/deleted/agent.selected/model.selected`; агент/модель шага берутся из `session.step.started` (Map по `sessionID\0assistantMessageID`, как в team-tokens) |
| `client.provider.list` (лимит контекста) | `ctx.model.get(providerID, modelID)` → `model.limit.context` (кэш на модель) |
| `client.session.summarize({providerID, modelID, auto})` + resolveModel/models.json | `ctx.session.compact({ sessionID, delivery: "queue" })` — модель V2 выбирает сам; resolveModel и fallback на models.json удалены за ненадобностью |
| `experimental.session.compacting` | `ctx.session.hook("compaction", (event) => event.messages.push({ role: "user", content: [{ type: "text", text: <снапшот state.json + pending> }] }))` — снапшот инъекцией в транскрипт (форма сообщения сверена с типами `@opencode/ai`: UserMessage) |
| `session.compacted` | `session.compaction.ended` / `session.compaction.failed` |
| `session.idle` + `.compact-pending.json` | переносится как есть; маркер теперь живёт до конца компакции (а не до запроса) |

Решённые семантики:

- **`after_compaction_auto`**: продолжение форсируется так — маркер `.compact-pending.json` (в нём `auto`, `phase`, `step`, `next_action`) потребляется только в обработчике `session.compaction.ended`; если `auto=true`, плагин ставит в очередь `ctx.session.prompt({ sessionID, text: "[AUTO-CONTINUE] …", delivery: "queue", metadata: { source: "team-compact", kind: "auto_continue" } })`. Для сабагентских сессий (context guard) отдельное продолжение не нужно: компакция в V2 выполняется на границе шага, и цикл сабагента продолжается сам.
- **Маркер `.compact-pending.json`**: создаётся в `team_checkpoint`, потребляется при `compaction.ended` (после успешного авто-продолжения), `compaction.failed`, при skip (policy ≠ plugin, phase=done) или при ошибке запроса компакции (чтобы не ретраить на каждом idle). Введён защиту от протухания: STALE_MS (15 мин) — старые маркеры удаляются со skip-событием (в V1 константа была мёртвым кодом). Пока компакция в полёте, сессия помечается в памяти (`busy`/`compacting`), guard и повторный idle пропускаются.
- **Context guard**: порог считается по `data.tokens` из `session.step.ended/failed` (input+cache.read+cache.write+output+reasoning), лимит — `ctx.model.get(...).limit.context`; throttling `min_interval_min` и все пороги — без изменений. team-lead/primary пропускаются (по `meta.agent`).
- **compaction.log**: прежние имена событий сохранены (`checkpoint`, `summarize_requested/failed`, `skipped`, `compacted`, `context_guard_*`); добавлены `compaction_failed`, `auto_continue_queued`, `auto_continue_failed`. Команда team-status читает только последнюю запись — совместимо.
- **Cleanup**: `setup` возвращает `() => abort.abort()` — подписка на события корректно обрывается при выгрузке плагина; `session.deleted` чистит `steps`/`sessions` по префиксу сессии.

Проверки:

- `node --check` обоих плагинов; RU/EN идентичны (`diff` пуст).
- Payload'ы перегенерированы `./build-deploy.sh RU EN`; сверены через установку deploy.sh в песочницу с канонами — identical (RU и EN).
- Полная установка: `exit=0`, Verification 12/12, 4/4, 10/10, 2/2, syntax OK (обе локали).
- **Живая проверка в реальном OpenCode V2 (v2.3.2)**: поднят `opencode serve` на временной установке (с очищенным `OPENCODE_CONFIG_DIR`/`OPENCODE_CONFIG_CONTENT`); в логе при создании сессии: `msg="loading plugin" id=.../team-compact entrypoint=.../index.js` и team-tokens — **без** `failed to load plugin`. Контрольный эксперимент с заведомо сломанным плагином (`throw` в `setup`) показал, что ошибка даёт `level=WARN message="failed to load plugin" plugin.id=broken` — т.е. отсутствие warning'ов у team-compact подтверждает успешное выполнение `setup()` (тул, compaction-хук, подписка на события).
- Функциональный прогон компакции (тул + компакция + авто-продолжение на живой модели) невозможен в песочнице (нет провайдера, EPERM на spawn) — покрывается Фазой 5 на машине пользователя.
- team-tokens не менялся (двухрежимный V1/V2 экспорт сохранён; его legacy-часть останется до конца окна поддержки V1).
- Изменения не закоммичены.

## Фаза 6. Shell-политика (v2.11-hybrid) и совместимость с OpenCode 2.6.x — ✅ ВЫПОЛНЕНА (2026-12-23)

### 6.1. Исполняемые shell-ограничения матрицы (п.2 аудита «Несоответствия»)

Решения заказчика: вариант B (дефолт + уточнение лидом), edit-deny защита матрицы, deny деструктивного git.

- `team-lead`: deny `shell *` → allow `git *`, `cd *`, `opencode models *`, `rm -rf team-workspace/*` → поверх allow deny `git push --force *`, `git push --force-with-lease *`, `git push -f *`, `git reset --hard *`, `git clean *`.
- `code-reviewer`: deny `shell *` → allow `cd *`, `pytest *`, `python -m pytest *`, `python3 -m pytest *` (дефолт pytest-стека). На шлюзе планирования лид дописывает allow-правила под стек проекта (конфиг применяется на лету), фиксирует `state.json → settings.shell_policy` (`reviewer_allow`, `applied_at`, `source`); `/team-resume` сверяет и восстанавливает набор. Заблокированная команда → `NEED_INPUT`, не обход.
- Все 11 субагентов: deny `edit` на `.opencode/agents/*`, `opencode.json*`, `.opencode/opencode.json*` — защита матрицы от самомодификации; лиду edit разрешён.
- Спека поднята до v2.11-hybrid: changelog, §2.1 (таблица + примечания 4, 8), §4.1 (схема + семантика п.28), §5.3, новый §5.24, критерии 77–80; чартер §4, readme, team-lead.md (раздел «Shell-политика», обязанность 21, planning-шлюз), code-reviewer.md, team-resume.
- deploy.sh verify: deny `shell *` + allow-наборы у lead/reviewer, deny деструктивного git у лида, edit-deny матрицы у субагентов.
- Остаточные ограничения зафиксированы в спеке: permissions — не песочница (раннер исполняет произвольный код проекта); file-based permissions не защищают от враждебного лида (trusted).

### 6.2. Критическая находка: каталог `.opencode/agent/` не обнаруживается в OpenCode 2.6.x

Живая проверка на opencode 2.6.7 (CLI) / 2.6.6 (сервис десктоп-приложения) показала: markdown-агенты загружаются **только из `.opencode/agents/`** (множественное число, актуальные docs V2). Единственное число работало на 2.3.2 (проверка Фаз 2–4), но в 2.6.x больше не обнаруживается — вся команда не загружалась. Подтверждено экспериментом: 0 агентов с `agent/`, 12/12 после переноса в `agents/`.

Исправление:

- `git mv RU/.opencode/agent RU/.opencode/agents` (и EN) — история сохранена.
- 122 ссылки `.opencode/agent/` → `.opencode/agents/` в канонах обеих локалей (чартер, спека, readme, 12 агентов, команды, скилл team-protocol).
- deploy.sh: 96 path-ссылок + 24 маркеров payload'ов на локаль; новая verify-проверка и warning о legacy-каталоге `.opencode/agent/` в целевом проекте (нерекурсивно, без удаления пользовательских файлов).
- Спека v2.11 changelog п.5 — переименование каталога.
- `build-deploy.sh` правок не требует (path-driven).

### Проверки Фазы 6

- `bash -n` обоих deploy.sh; кодовые части RU/EN идентичны (diff пуст).
- Полная установка обеих локалей в песочницу: `exit=0`, Verification 12/12 · 4/4 · 10/10 · 2/2 + новые строки shell-политики и edit-deny; payload'ы побайтно идентичны канонам (readme → TEAM-README.txt, как задумано).
- Legacy-warning проверен повторной установкой в каталог с `.opencode/agent/` — срабатывает.
- **Живая проверка (сервис 2.6.6, `opencode api` с location)**: свежая установка — после boot инстанса (создание сессии) загружаются все 12 агентов команды + 7 встроенных; permissions по API: deny `shell *` + allow-наборы у lead/reviewer, deny деструктивного git, edit-deny `.opencode/agents/*` у субагентов — всё применено корректно (last-match-wins поверх глобального конфига).
- Нюанс проверки: первый запрос к новому location возвращает пустой список агентов до boot инстанса (создание сессии) — это ленивая инициализация, не дефект команды.
- Функциональный прогон shell-сканера на живой модели (составные команды, fail-closed eval) — в рамках Фазы 5 на боевом проекте.
- Изменения не закоммичены.
