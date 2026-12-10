<div align="center">
  <img src="web/public/favicon.svg" width="60" height="60" alt="Логотип sidegate" />
  <h1>sidegate</h1>
  <p><strong>Xray для ARM64-шлюзов UniFi OS — в виде нативных WireGuard VPN-клиентов UniFi.</strong></p>

  <p>
    <a href="README.md"><img src="https://img.shields.io/badge/English-27272a?style=for-the-badge" alt="English" /></a>
    <a href="README.ru.md"><img src="https://img.shields.io/badge/%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-7552db?style=for-the-badge" alt="Русский" /></a>
  </p>

  <p>
    <a href="https://github.com/MeafQ/sidegate/releases/latest"><img src="https://img.shields.io/github/v/release/MeafQ/sidegate?color=7552db&label=release" alt="Последний релиз" /></a>
    <a href="deploy/xray.pin"><img src="https://img.shields.io/badge/Xray--core-v26.10.31-27272a" alt="Xray-core v26.10.31" /></a>
    <img src="https://img.shields.io/badge/UniFi%20OS-ARM64-006fff" alt="UniFi OS ARM64" />
    <a href="LICENSE"><img src="https://img.shields.io/github/license/MeafQ/sidegate?color=27272a" alt="Лицензия MIT" /></a>
  </p>

  <p>
    <a href="#возможности">Возможности</a> ·
    <a href="#установка">Установка</a> ·
    <a href="#поддерживаемые-протоколы-и-форматы">Форматы</a> ·
    <a href="#ограничения">Ограничения</a> ·
    <a href="#документация">Документация</a>
  </p>

  <br />

  <img src="docs/img/hero-ru.png" alt="Обзор sidegate в тёмной и светлой теме с клиентом UniFi OS, VPN-клиентами и назначенными выходами" width="100%" />
  <p><sub>До 8 WireGuard VPN-клиентов + клиент UniFi OS · Тёмная и светлая темы · RU / EN · За авторизацией UniFi</sub></p>
</div>

> [!NOTE]
> **Бета (`0.x`):** Протестировано на UniFi Cloud Gateway Ultra (UniFi OS 6.0.4, Network 11.0.99). Остальные ARM64-шлюзы UniFi OS используют тот же стек, но не проверялись. До `1.0` возможны ломающие изменения.

---

## Возможности

### Клиент UniFi OS

<table>
  <tr>
    <td width="56%" valign="top">
      <p>Направляйте собственные службы шлюза — <strong>UniFi OS и Network</strong> (удалённый доступ, обновления приложений и прошивок), а также выбранные установленные приложения вроде <strong>Protect</strong>, <strong>Drive</strong>, <strong>Access</strong>, <strong>Talk</strong> и <strong>Connect</strong> — через любой выход или маршрут, не занимая ни одного из 8 слотов VPN-клиентов UniFi.</p>
      <ul>
        <li><strong>Откат на WAN (fail-open)</strong> при отказе выхода — доступ к шлюзу не теряется</li>
        <li><strong>Локальный и LAN-трафик идёт напрямую</strong> — проксируются только публичные IPv4-адреса</li>
        <li><strong>Переключатели по приложениям</strong> для установленных сервисов UniFi прямо в меню плитки</li>
        <li>Прозрачная маршрутизация <strong>TCP и UDP</strong> (включая STUN / TURN для удалённого доступа и Protect)</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/unifi-os-ru.png" alt="Плитка UniFi OS на странице Обзор с открытыми настройками служб UniFi OS и Network, Protect и Drive" width="100%" />
    </td>
  </tr>
</table>

---

### Маршруты и проверка совпадений

Собирайте правила из доменов, IPv4 CIDR, geo-тегов, подписок и профилей маршрутизации в общие маршруты для VPN-клиентов. Поиск сразу подсвечивает сработавшее правило; недоступные выходы блокируются (fail-closed).

<img src="docs/img/route-ru.png" alt="Редактор маршрута с подсветкой сработавшего правила для youtube.com" width="100%" />

---

### Списки правил и профили маршрутизации

Ручные списки, автообновляемые удалённые фиды, теги `geosite.dat` / `geoip.dat` и многосекционные профили маршрутизации — с числом записей и ссылками на маршруты.

<img src="docs/img/rulesets-ru.png" alt="Страница списков правил с раскрытым профилем маршрутизации и числом записей" width="100%" />

---

### Рейтинг серверов и диагностика за 7 дней

Фильтрация серверов всех источников по статусу, стране, источнику и протоколу с ранжированием по пингу, джиттеру и 7-дневной надёжности.

<img src="docs/img/servers-ru.png" alt="Таблица всех серверов со статусами, флагами стран, протоколами, пингом p50/p95 и надёжностью" width="100%" />

<table>
  <tr>
    <td width="56%" valign="top">
      <h4>Автопереключение на стороне демона</h4>
      <p>Заменяет observatory Xray активными TCP/UDP-проверками, детектором зависших TCP-соединений и отслеживанием обрывов WAN.</p>
      <ul>
        <li>7-дневный график <strong>p50 / p95</strong> и отметки сбоев</li>
        <li>Двухэтапное подтверждение сбоя и быстрый уход с медленных узлов</li>
        <li>Мгновенный <strong>Тест</strong> и ручное закрепление сервера</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/server-details-ru.png" alt="Карточка сервера с протоколом, использованием и 7-дневным графиком p50/p95 и сбоев" width="100%" />
    </td>
  </tr>
</table>

---

### Подписки и квоты

Распаковывает фиды в список серверов без дублей (убирая правила и DNS провайдера), отслеживая срок подписки, остаток трафика и 7-дневную стабильность.

<img src="docs/img/source-ru.png" alt="Страница источника со сроком подписки, остатком трафика, 7-дневной историей и списком серверов" width="100%" />

---

### Журнал переключений

Последние 200 переключений с фильтрацией по клиенту и причине и подробными раундами проверок.

<img src="docs/img/events-ru.png" alt="Журнал событий с раскрытым переключением и таблицей проверок" width="100%" />

---

## Установка

Добавляет два systemd-сервиса и монтирует `/sidegate/` за авторизацией UniFi. [Что меняется на шлюзе](docs/install.md#what-it-changes-on-the-gateway) · [Удаление](docs/operate.md#uninstall)

```sh
curl -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

1. Откройте `https://<ip-шлюза>/sidegate/` и вставьте API-ключ UniFi Network в **Настройках**.
2. **Добавить → Источник** — импортируйте подписку или список серверов.
3. **Добавить клиента** на странице **Обзор** и назначьте выход или маршрут.
4. Направьте устройства, VLAN или домены через этот VPN-клиент в **Policy Table** UniFi.

Обновления доступны прямо в **Настройках → Обновления**. Подробнее: [First steps](docs/install.md#first-steps).

---

## Поддерживаемые протоколы и форматы

| Категория | Поддержка |
| --- | --- |
| **Протоколы** | VLESS (Reality + `mldsa65Verify`, XHTTP, ECH, VLESS encryption, TCP-фрагментация), VMess, Trojan, Shadowsocks, Hysteria2 (`finalmask` / Salamander), SOCKS, HTTP |
| **Источники** | Ссылки (base64 и текст), Xray JSON, sing-box JSON, Clash / Mihomo YAML, SIP008 |
| **Списки правил** | Plain / Xray домены и IPv4 CIDR, `geosite.dat` / `geoip.dat`, Clash / Mihomo YAML, Surge, sing-box JSON, AdGuard, hosts, JSON-профили маршрутизации |

---

## Ограничения

- **Только IPv4.** IPv6-трафик маршрутизируемых устройств может по-прежнему выходить через WAN (клиент UniFi OS отклоняет публичный IPv6 у выбранных служб, чтобы они переключались на проксируемый IPv4).
- **Лимит 8 VPN-клиентов.** Новый WireGuard-клиент не создастся, если в UniFi уже настроено 8 (включая отключённые). Клиент **UniFi OS** слот VPN-клиента не занимает.
- **Единые права доступа.** Любой владелец или суперадминистратор UniFi OS получает полный доступ к sidegate, включая обновления (пользователи без прав администратора получают отказ).

---

## Документация

[Install & first steps](docs/install.md) · [Operate & uninstall](docs/operate.md) · [Build from source](docs/build.md) · [Architecture](docs/architecture.md)

## Лицензия

[MIT](LICENSE). Релизные сборки включают Xray под лицензией [MPL-2.0](deploy/XRAY-LICENSE).
