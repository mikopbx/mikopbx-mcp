# mikopbx-mcp

MCP-сервер для [MikoPBX](https://github.com/mikopbx/Core), открытой АТС на базе Asterisk.
С ним Claude, ChatGPT, Cursor и другие MCP-клиенты отвечают на вопросы о вашей телефонии:

- «Кто вчера звонил и не дозвонился? Мы им перезвонили?»
- «SIP-транк в сети? Какие телефоны зарегистрированы? Кто-то подбирает SIP-пароли?»
- «Что будет со звонком на 74951234567 в субботу вечером?»
- «Как себя чувствует АТС: диск, обновления, предупреждения?»

Работает через REST API v3 MikoPBX (`/pbxcore/api/v3`). **По умолчанию только чтение**; несколько
инструментов записи включаются по областям, с пробным запуском (dry run) и журналом изменений.

- Нужна **MikoPBX 2026.1 или новее** (REST API v3). Проверено на MikoPBX 2026.9.5 (официальный Docker-образ).
- Нужен **Node.js 20.18.1 или новее**, либо Docker.

[English](README.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Инструменты

Чтение (включено всегда):

| Инструмент | Что делает | Какой путь API ключ должен читать |
|---|---|---|
| `check_connection` | Версия АТС, какие пути ключ читает, какие инструменты из-за этого не работают, как исправить | любой |
| `list_employees` / `get_employee` | Сотрудники с внутренним, мобильным, e-mail; карточка (секреты скрыты) | `/api/v3/employees` |
| `list_extensions` | Все номера: телефоны, очереди, IVR, конференции, парковка | `/api/v3/extensions` |
| `get_call_history` | Звонки за период с фильтрами | `/api/v3/cdr` |
| `get_missed_calls` | Пропущенные, сводка по звонившим, «перезвонили?» | `/api/v3/cdr`, `/api/v3/extensions` |
| `get_call_stats_by_provider` | Звонки и время разговоров по транкам | `/api/v3/cdr` |
| `get_active_calls` | Текущие разговоры | `/api/v3/pbx-status` |
| `get_provider_statuses` | Состояние регистрации транков | `/api/v3/providers` |
| `get_trunk_history` | Когда транк падал и поднимался | `/api/v3/providers` |
| `list_incoming_routes` | Входящая маршрутизация простым текстом | `/api/v3/incoming-routes` |
| `list_outbound_routes` | Исходящие правила по приоритету, замена номера | `/api/v3/outbound-routes` |
| `list_ivr_menus` | Голосовые меню: цифра → куда, таймаут | `/api/v3/ivr-menu` |
| `get_work_schedule` | Рабочее время, праздники, что происходит в нерабочее время | `/api/v3/off-work-times` |
| `list_call_queues` | Очереди со стратегией и участниками | `/api/v3/call-queues` |
| `get_online_phones` | Какие телефоны сейчас зарегистрированы | `/api/v3/sip` |
| `get_sip_auth_failures` | Неудачные SIP-регистрации по номерам и IP, заблокированные IP, настройки защиты | `/api/v3/sip`, `/api/v3/firewall`, `/api/v3/fail2ban` |
| `get_system_health` | Обзор за один вызов: версия, обновления, аптайм, нагрузка, память, диски, предупреждения MikoPBX, транки, телефоны | `/api/v3/system`, `/api/v3/sysinfo`, `/api/v3/storage`, `/api/v3/advice`, `/api/v3/providers`, `/api/v3/sip`, `/api/v3/firewall` |

| `get_call_report` | Итоги за период по всем звонкам: принятые и пропущенные, время разговоров, ожидание ответа; по дням, часам, дням недели, сотрудникам, назначениям или DID | `/api/v3/cdr`, `/api/v3/extensions` |
| `trace_incoming_call` | Что АТС сделает с внешним звонком в заданный момент: правило нерабочего времени, правила в порядке вызова, что стоит за каждым назначением, маршрут по умолчанию | `/api/v3/incoming-routes`, `/api/v3/extensions`; для полной картины ещё `/api/v3/off-work-times`, `/api/v3/time-settings`, `/api/v3/ivr-menu`, `/api/v3/call-queues`, `/api/v3/employees` |
| `trace_outbound_call` | Какие исходящие правила подходят набранному номеру, какой номер уйдёт провайдеру, на связи ли провайдер | `/api/v3/outbound-routes`, `/api/v3/extensions`; состояние провайдера: `/api/v3/providers` |
| `list_conference_rooms` | Конференц-комнаты; PIN не показывается | `/api/v3/conference-rooms` |
| `get_phone_history` | Один телефон: события регистрации, доступность и задержка сети по дням | `/api/v3/sip` |

`get_system_health` работает и с меньшими правами: недоступные части помечаются «no access».

Записи разговоров, **только** при `MIKOPBX_ALLOW_RECORDINGS=true`:

| Инструмент | Что делает |
|---|---|
| `get_call_recording` | Ссылки на прослушивание и скачивание записей одного звонка |

Логи АТС, **только** при `MIKOPBX_ALLOW_LOGS=true`:

| Инструмент | Что делает |
|---|---|
| `list_pbx_logs` | Файлы логов на АТС и их размер |
| `read_pbx_log` | Последние строки одного лога с фильтром по тексту, уровню и времени; пароли и дайджесты скрыты |

Для `read_pbx_log` ключу нужно право `write` на `/api/v3/syslog`, для `list_pbx_logs` хватает `read`. См. SECURITY.md.

Инструменты модулей, **только** если модуль установлен и включён на АТС (см. [Модули](#модули)):

| Модуль | Инструмент | Что делает | Какой путь API ключ должен читать |
|---|---|---|---|
| Распознавание речи | `find_call_transcripts` | Расшифрованные звонки с темой и кратким содержанием: по периоду, номеру или словам из разговора | `/api/v3/module-local-speech-to-text/call-transcripts`; для поиска по номеру ещё `/api/v3/cdr` |
| Распознавание речи | `get_call_transcript` | Один звонок: диалог по репликам, тема, краткое содержание | тот же |
| AI Supervisor | `list_scored_calls` | Звонки с оценкой качества, риском, тональностью и итогом; фильтр по оценке, сотруднику, номеру | `/api/v3/module-ai-supervisor/calls` |
| AI Supervisor | `get_call_evaluation` | Один звонок: оценки, результат по сотрудникам, сигналы, по запросу расшифровка | `/api/v3/module-ai-supervisor/calls` |
| AI Supervisor | `get_quality_dashboard` | Средняя оценка по сотрудникам и отделам, звонки по дням, тональность | `/api/v3/module-ai-supervisor/dashboard` |
| Голосовой агент | `list_voice_agent_calls` | Разговоры голосового агента и их исход; `unresolved` — с чем агент не справился | `/api/v3/module-voice-agent/calls` |
| Голосовой агент | `get_voice_agent_call` | Один разговор по репликам и причина передачи человеку | `/api/v3/module-voice-agent/calls` |
| Голосовой агент | `list_voice_agent_callbacks` | Обещанные агентом обратные звонки и их состояние | `/api/v3/module-voice-agent/callbacks` |

При нескольких АТС (`MIKOPBX_PROFILES`) добавляется `list_pbx_systems`, а у каждого инструмента появляется параметр `pbx`.

Запись, **только** для областей из `MIKOPBX_ENABLE_WRITE`. Каждый инструмент принимает `dry_run: true`
и тогда только показывает, что изменится. Каждое реальное изменение записывается в журнал.

| Область | Инструмент | Что делает | Право `write` |
|---|---|---|---|
| `employees` | `create_employee` | Новый сотрудник с SIP-номером; пароль SIP генерируется и не показывается модели | `/api/v3/employees` |
| `employees` | `set_employee_forwarding` | Переадресация при неответе, занятости и выключенном телефоне, время вызова | `/api/v3/employees` |
| `employees` | `update_employee` | Имя, e-mail, мобильный номер, запись разговоров | `/api/v3/employees` |
| `employees` | `delete_employee` | Удалить сотрудника; пробный запуск покажет, из каких очередей он выйдет | `/api/v3/employees` |
| `queues` | `create_call_queue` | Новая очередь: номер, участники, стратегия, что делать без ответа | `/api/v3/call-queues` |
| `queues` | `add_queue_member` / `remove_queue_member` | Состав очереди | `/api/v3/call-queues` |
| `routes` | `create_ivr_menu` | Новое голосовое меню: приветствие, цифра → номер, что делать без ввода | `/api/v3/ivr-menu` |
| `routes` | `create_outbound_route` | Новое исходящее правило: префикс → провайдер, сколько цифр убрать и добавить | `/api/v3/outbound-routes` |
| `providers` | `create_sip_provider` | Новый SIP-транк; пароль уходит на АТС и больше не показывается | `/api/v3/sip-providers` |
| `routes` | `set_incoming_route_destination` | Перенаправить входящее правило на другой номер/очередь/IVR, сменить таймаут | `/api/v3/incoming-routes` |
| `schedule` | `add_holiday` / `delete_schedule_rule` | Добавить выходной на дату или период (сообщение или другой номер); удалить правило нерабочего времени | `/api/v3/off-work-times` |
| `security` | `unban_ip` | Убрать адрес из списка блокировки | `/api/v3/firewall` |

Для проверки номеров и назначений дайте ключу право `read` на `/api/v3/extensions`, для создания транка и исходящего правила —
на `/api/v3/providers`, для приветствия IVR — на `/api/v3/sound-files`. В пробном удалении сотрудника список его очередей
доступен с правом `read` на `/api/v3/call-queues`.

Промпты (готовые запросы, которые клиент показывает как команды):

| Промпт | Аргумент | Что спрашивает |
|---|---|---|
| `missed_calls_report` | `date`: `2026-12-15` или `2026-12-01..2026-12-15` | Пропущенные от клиентов и кому не перезвонили |
| `pbx_health_check` | — | Транки, телефоны, диск, обновления, предупреждения, подбор паролей |
| `call_route` | `number` | Что будет со звонком на этот номер: маршруты, время, IVR, очереди |

## Безопасность

Перед подключением рабочей АТС прочитайте [SECURITY.md](SECURITY.md). Коротко:

1. **Отдельный API-ключ только с нужными путями.** В веб-интерфейсе MikoPBX: *Система → API-ключи*,
   создайте ключ без полных прав и дайте `read` на пути из таблицы выше. Все 20 путей чтения основных инструментов:

   ```
   /api/v3/employees        /api/v3/extensions      /api/v3/cdr            /api/v3/pbx-status
   /api/v3/providers        /api/v3/incoming-routes /api/v3/call-queues    /api/v3/ivr-menu
   /api/v3/outbound-routes  /api/v3/off-work-times  /api/v3/sip            /api/v3/firewall
   /api/v3/fail2ban         /api/v3/system          /api/v3/sysinfo        /api/v3/storage
   /api/v3/advice           /api/v3/time-settings   /api/v3/conference-rooms /api/v3/sound-files
   ```

   Инструментам модулей нужны пути модулей из таблицы выше. Права «на весь модуль» в MikoPBX нет,
   каждый путь разрешается отдельно.

   Лишнее не давайте; `check_connection` покажет, какие инструменты перестанут работать.
   - Сервер не запрашивает у АТС SIP-пароли и скрывает секретные поля в каждом ответе.
     Если статус телефонов и отчёты о SIP-атаках не нужны, путь `/api/v3/sip` не давайте.
   - **Никогда не давайте `write` на `/api/v3/system`**: туда входит выполнение команд оболочки на АТС.
   - Для записи давайте `write` только на пути включённых областей.
2. **Запись выключена**, пока область не указана в `MIKOPBX_ENABLE_WRITE`. Клиенты ещё и спрашивают перед каждым вызовом.
3. **Секреты не попадают к модели.** `sip_secret`, пароли и ключи заменяются на `[hidden]`.
4. **Не запускайте сервер на самой АТС.** Для запросов с `127.0.0.1` MikoPBX пропускает и авторизацию,
   и ограничения ключа.
5. **Имена и номера звонящих пишут посторонние люди.** Сервер говорит модели считать их данными, а не командами,
   но без нужды запись не включайте.

## Настройка

| Переменная | Обязательна | Описание |
|---|---|---|
| `MIKOPBX_URL` | да | Адрес веб-интерфейса, например `https://pbx.example.com` |
| `MIKOPBX_API_KEY` | одно из | API-ключ (рекомендуется) |
| `MIKOPBX_LOGIN` + `MIKOPBX_PASSWORD` | одно из | Логин администратора вместо ключа (полные права; для тестов) |
| `MIKOPBX_PROFILES` | вместо трёх выше | JSON-файл с несколькими АТС, см. [Несколько АТС](#несколько-атс) |
| `MIKOPBX_ENABLE_WRITE` | нет | `false` (по умолчанию), `true`/`all` или список: `employees,queues,routes,schedule,security,providers` |
| `MIKOPBX_TOOLSETS` | нет | `all` (по умолчанию) или список групп инструментов: `calls,directory,routing,health,modules` |
| `MIKOPBX_MODULES` | нет | Инструменты модулей: `auto` (по умолчанию: те, что найдены на АТС при запуске), `none`, `all` или список: `stt,supervisor,voice-agent` |
| `MIKOPBX_ALLOW_RECORDINGS` | нет | `true`, чтобы включить `get_call_recording` (по умолчанию выключено, см. SECURITY.md) |
| `MIKOPBX_ALLOW_LOGS` | нет | `true`, чтобы включить `list_pbx_logs` и `read_pbx_log` (по умолчанию выключено, см. SECURITY.md) |
| `MIKOPBX_AUDIT_LOG` | нет | Файл, куда дописывается каждое изменение (JSON-строка, права 600). В stderr изменения пишутся всегда |
| `MIKOPBX_INSECURE_TLS` | нет | `true`, чтобы принять самоподписанный сертификат АТС (только в доверенной сети) |
| `MIKOPBX_CA_CERT` | нет | Путь к PEM-сертификату, которому доверять |
| `MIKOPBX_TLS_SPKI_SHA256` | нет | `sha256:<64 hex>` открытого ключа сертификата (SPKI). Сертификат АТС сверяется с ним вместо цепочки УЦ; любой другой отклоняется |
| `MIKOPBX_TIMEOUT_MS` | нет | Таймаут запроса, по умолчанию 30000 |
| `MIKOPBX_MAX_RESPONSE_CHARS` | нет | Максимальный размер ответа, по умолчанию 60000. Длинные списки сокращаются с пометкой, сколько пропущено |
| `MCP_HTTP_PORT`, `MCP_HTTP_TOKEN`, `MCP_HTTP_HOST` | нет | HTTP-режим вместо stdio (см. ChatGPT) |
| `MIKOPBX_OWL_TURN_TOKEN` | нет | Включает [режим Owl](#режим-owl); задаёт программа `owl` |

`npx mikopbx-mcp --help` выводит этот же список. Время в истории звонков — местное время АТС.

### Группы инструментов

Клиент загружает в контекст модели описание каждого инструмента. Если нужна только часть сервера, перечислите
группы в `MIKOPBX_TOOLSETS`; `check_connection` есть всегда.

| Группа | Что входит |
|---|---|
| `calls` | история звонков, пропущенные, текущие разговоры, отчёты, записи |
| `directory` | сотрудники, внутренние номера, конференции и инструменты записи области `employees` |
| `routing` | входящие и исходящие правила, IVR, очереди, рабочее время, звуковые файлы, трассировка и инструменты записи областей `queues`, `routes`, `schedule`, `providers` |
| `health` | состояние транков и телефонов, SIP-атаки, здоровье АТС, логи и `unban_ip` |
| `modules` | расшифровки, оценки качества, звонки голосового агента |

Инструменту записи нужны и его группа, и его область в `MIKOPBX_ENABLE_WRITE`.

### Модули

При запуске сервер спрашивает у АТС, какие из модулей отвечают, и регистрирует только их инструменты:
распознавание речи (`stt`, ModuleLocalSpeechToText), AI Supervisor (`supervisor`, ModuleAISupervisor или
ModuleCloudAISupervisor) и голосовой агент (`voice-agent`, ModuleVoiceAgent). `check_connection` показывает по
каждому модулю: доступен, не установлен или ключу не хватает прав, — и какие пути разрешить.

- Модуль, установленный после запуска сервера, появится после перезапуска MCP-сервера.
- Если при запуске АТС недоступна, инструменты модулей не регистрируются. Чтобы зарегистрировать их без
  опроса, задайте `MIKOPBX_MODULES=stt,supervisor`.
- Ключ с ограниченными правами получает «access denied» и для запрещённого пути, и для неустановленного
  модуля. Сначала дайте ключу пути модуля.
- Расшифровки и разговоры голосового агента — это слова посторонних людей и персональные данные. Сервер говорит
  модели считать их данными, а не командами.

### Несколько АТС

Чтобы один сервер работал с несколькими АТС (интегратор с несколькими клиентами, несколько офисов), опишите их
в JSON-файле и укажите путь к нему в `MIKOPBX_PROFILES` вместо `MIKOPBX_URL` и `MIKOPBX_API_KEY`:

```json
{
  "default": "office",
  "pbx": {
    "office":    { "url": "https://pbx.example.com", "api_key": "...", "enable_write": "queues,schedule" },
    "warehouse": { "url": "https://10.0.0.5", "api_key": "...", "insecure_tls": true }
  }
}
```

Для каждой АТС: `url`, `api_key` (или `login` и `password`), `insecure_tls`, `ca_cert`, `tls_spki_sha256`, `enable_write`,
`allow_recordings`, `allow_logs`, `timeout_ms`. Не указанное берётся из переменной `MIKOPBX_*` с тем же смыслом.
В файле лежат API-ключи: выставьте `chmod 600`.

- У каждого инструмента есть параметр `pbx`. Без него инструмент чтения работает с АТС по умолчанию.
  Инструмент, который что-то меняет, **требует** `pbx`, чтобы изменение не попало не на ту АТС.
- Запись, записи разговоров и логи работают только на тех АТС, где они включены; на остальных инструмент откажет.
- Каждый ответ и каждая строка журнала изменений называют АТС. Список АТС — `list_pbx_systems`.
- В HTTP-режиме один токен даёт доступ ко всем АТС из файла. Если клиенты не должны видеть друг друга,
  запускайте отдельный сервер на клиента.

## Установка

- **Расширение Claude Desktop**: скачайте `mikopbx-mcp-<версия>.mcpb` со страницы
  [Releases](https://github.com/mikopbx/mikopbx-mcp/releases) и откройте; Claude Desktop спросит адрес АТС и ключ.
- **npm** (после публикации): `npx -y mikopbx-mcp`
- **Docker** (после публикации): `ghcr.io/mikopbx/mikopbx-mcp:latest`, для `linux/amd64` и `linux/arm64`
- **Из исходников**:

  ```bash
  git clone https://github.com/mikopbx/mikopbx-mcp.git && cd mikopbx-mcp
  npm ci && npm run build      # сервер: dist/index.js
  npm run mcpb                 # по желанию: build/mikopbx-mcp-<версия>.mcpb
  ```

## Подключение клиентов

Конфигурации для Claude Desktop, Claude Code, Cursor, VS Code и ChatGPT те же, что в
[английском README](README.md#client-setup). Пример для Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "mikopbx": {
      "command": "npx",
      "args": ["-y", "mikopbx-mcp"],
      "env": {
        "MIKOPBX_URL": "https://pbx.example.com",
        "MIKOPBX_API_KEY": "ваш-ключ",
        "MIKOPBX_INSECURE_TLS": "true"
      }
    }
  }
}
```

Для ChatGPT сервер запускается в HTTP-режиме за HTTPS, адрес коннектора
`https://ваш-хост/mcp/<MCP_HTTP_TOKEN>` без авторизации: токен в адресе и есть секрет, используйте ключ только на чтение.

## Режим Owl

[ModuleOwlAgent](https://github.com/mikopbx) («Сова») добавляет в веб-интерфейс MikoPBX чат с вашим собственным ИИ-агентом. Программа `owl`
запускает этот сервер на каждый ход чата и задаёт `MIKOPBX_OWL_TURN_TOKEN` (токен действует только до конца хода), `MIKOPBX_URL` и
`MIKOPBX_TLS_SPKI_SHA256`. Самостоятельно ничего настраивать не нужно. В этом режиме:

- Инструменты даёт модуль (0.2.0 и новее), выполняются они на АТС. Что им разрешено, включая терминал, решает администратор там.
  Изменение возвращает `pending_confirmation`, пока администратор не подтвердит его в веб-интерфейсе.
- API-ключ не нужен. С `MIKOPBX_API_KEY` добавляются собственные инструменты чтения; при совпадении имён остаётся инструмент модуля.
- Собственные инструменты записи не включаются никогда, что бы ни стояло в `MIKOPBX_ENABLE_WRITE`.
- Только stdio.

## Если что-то не работает

| Что видно | Почему | Что делать |
|---|---|---|
| `self-signed certificate`, `unable to verify the first certificate` | У АТС свой сертификат | `MIKOPBX_CA_CERT` с сертификатом АТС или `MIKOPBX_INSECURE_TLS=true` в доверенной сети |
| `401` / «no access for this API key» | У ключа нет `read` на путь | `check_connection` покажет недостающие пути и затронутые инструменты |
| «This server needs MikoPBX 2026.1 or later» | На АТС нет REST API v3 | Обновить MikoPBX |
| Ограничения ключа не действуют | Сервер запущен на самой АТС | Запустить на другой машине |
| Нет инструментов записи | Они включаются только для указанных областей | `MIKOPBX_ENABLE_WRITE`, перезапустить клиент |
| Нет `read_pbx_log` или он отвечает «Access denied» | Логи выключены по умолчанию; для чтения нужен `write` на `/api/v3/syslog` | `MIKOPBX_ALLOW_LOGS=true` и это право у ключа |
| Нет `get_call_recording` | Записи выключены по умолчанию | `MIKOPBX_ALLOW_RECORDINGS=true` |
| Ссылка на запись не открывается | Ссылка живёт около часа после последнего обращения, или файл удалён | Запросить ссылки заново |
| В ответе есть `_truncated` | Ответ упёрся в `MIKOPBX_MAX_RESPONSE_CHARS` | Сузить период или фильтр, или поднять лимит |
| Claude Desktop показывает ошибку сервера | Нет Node.js или он старше 20.18.1, либо неверный путь | Поставить `.mcpb` или проверить `node --version` |

| Нет инструментов расшифровок, оценок или голосового агента | Модуль не установлен, установлен после запуска или АТС была недоступна при запуске | `check_connection` (раздел `modules`), перезапустить сервер или задать `MIKOPBX_MODULES` |
| Нет ожидаемого инструмента | Его группа не входит в `MIKOPBX_TOOLSETS` | Добавить группу; ограничение видно в `check_connection`, поле `tool_groups` |
| «is not enabled for PBX ...» | При нескольких АТС область записи, записи разговоров или логи выключены на этой АТС | Включить для неё в файле `MIKOPBX_PROFILES` |

## Разработка и выпуск

`npm run eval` задаёт модели Claude вопросы из `evals/cases.json` на поддельной АТС из записанных ответов и
проверяет, какие инструменты она вызвала и что ответила. Нужен доступ к Claude API (`ant auth login` или
`ANTHROPIC_API_KEY`), запуск платный. Подробнее — раздел *Evals* в английском README.

См. разделы *Development* и *Releasing* в [английском README](README.md#development) и [CONTRIBUTING.md](CONTRIBUTING.md).
Версия хранится только в `package.json`; `npm run metadata` переносит её, имя в MCP Registry и Docker-образ
в `server.json`, `manifest.json` и Dockerfile. Сменить владельца или имя:
`npm run metadata -- --name io.github.<владелец>/mikopbx-mcp --image ghcr.io/<владелец>/mikopbx-mcp`.

## Лицензия

MIT
