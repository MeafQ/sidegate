<div align="center">
  <img src="web/public/favicon.svg" width="60" height="60" alt="Логотип sidegate" />
  <h1>sidegate</h1>
  <p><strong>Xray для ARM64-шлюзов UniFi OS с нативными WireGuard VPN-клиентами.</strong></p>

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
    <a href="#установка">Установка</a> ·
    <a href="#возможности">Возможности</a> ·
    <a href="#поддерживаемые-протоколы-и-форматы">Форматы</a> ·
    <a href="#ограничения">Ограничения</a> ·
    <a href="#документация">Документация</a>
  </p>

  <br />

  <img src="docs/img/hero-ru.png" alt="Обзор sidegate в тёмной и светлой теме с VPN-клиентами и назначенными выходами" width="100%" />
  <p><sub>До 8 WireGuard VPN-клиентов · Тёмная и светлая темы · RU / EN · За авторизацией UniFi</sub></p>
</div>

> [!NOTE]
> **Бета (`0.x`):** Проверено на UniFi Cloud Gateway Ultra (UniFi OS 6.0.4, Network 11.0.99). Другие ARM64-шлюзы UniFi OS устроены так же, но не тестировались. До версии `1.0` возможны несовместимые изменения.

---

## Установка

Ставит два systemd-сервиса и открывает `/sidegate/` за авторизацией UniFi. [Что меняется на шлюзе](docs/operate.ru.md#что-меняется-на-шлюзе) · [Удаление](docs/operate.ru.md#удаление)

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/MeafQ/sidegate/releases/latest/download/install.sh | sh
```

1. Откройте `https://<ip-шлюза>/sidegate/` и добавьте API-ключ UniFi Network в **Настройках**.
2. Через **Добавить → Источник** импортируйте подписку или вставьте ссылки на серверы.
3. На странице **Обзор** нажмите **Добавить клиента** и выберите выход или маршрут.
4. Направьте нужные устройства или VLAN через этот клиент в **Policy Table** UniFi.

Обновления устанавливаются в **Настройках → Обновления**. Ручная установка, сборка и восстановление — в [руководстве по обслуживанию](docs/operate.ru.md).

---

## Возможности

### Маршрутизация

Направляйте домены, IP-диапазоны, geo-теги и внешние списки через разные выходы внутри одного VPN-клиента. В строке поиска можно проверить, под какое правило попадёт конкретный адрес.

<img src="docs/img/route-ru.png" alt="Редактор маршрута с подсветкой сработавшего правила для youtube.com" width="100%" />

---

### Списки правил

Храните ручные списки, подписки по URL, теги `geosite.dat` / `geoip.dat` и профили маршрутизации в одном месте — их можно переиспользовать в разных маршрутах.

<img src="docs/img/rulesets-ru.png" alt="Страница списков правил с раскрытым профилем маршрутизации" width="100%" />

---

### Группы серверов и автопереключение

Собирайте собственные группы серверов из всех подписок по фильтрам (страна, регион, протокол, источник или шаблон имени) либо вручную. Серверы автоматически сортируются по пингу, джиттеру и стабильности, чтобы трафик шёл через быстрые и рабочие узлы.

<img src="docs/img/servers-ru.png" alt="Пользовательская группа серверов с фильтрами по региону и имени, отсортированная по пингу и стабильности" width="100%" />

<table>
  <tr>
    <td width="56%" valign="top">
      <h4>Автопереключение</h4>
      <p>Проверяет серверы в фоне и переключает трафик, если текущий перестал отвечать или заметно замедлился.</p>
      <ul>
        <li>График пинга и переключений за 7 дней</li>
        <li>Проверки TCP/UDP и обнаружение зависших соединений</li>
        <li>Ручной тест и закрепление конкретного сервера</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/server-details-ru.png" alt="Карточка сервера с протоколом, использованием и графиком пинга за 7 дней" width="100%" />
    </td>
  </tr>
</table>

---

### Подписки

Импортируйте подписки по URL или вставляйте ссылки напрямую. Подписки обновляются по расписанию; если провайдер отдаёт срок действия и остаток трафика, они тоже отображаются.

<img src="docs/img/source-ru.png" alt="Страница источника со списком серверов, сроком действия и остатком трафика" width="100%" />

---

### События

Журнал последних переключений: когда и почему трафик ушёл на другой сервер.

<img src="docs/img/events-ru.png" alt="Страница событий с раскрытой записью о переключении" width="100%" />

---

### UniFi OS

<table>
  <tr>
    <td width="56%" valign="top">
      <p>Направляет трафик самого шлюза — UniFi OS, Network и выбранных приложений вроде Protect или Drive — через любой выход или маршрут.</p>
      <ul>
        <li>Если выход недоступен, трафик идёт напрямую через WAN</li>
        <li>Локальные и LAN-подключения не затрагиваются</li>
      </ul>
    </td>
    <td width="44%" align="center" valign="middle">
      <img src="docs/img/unifi-os-ru.png" alt="Плитка UniFi OS с открытыми переключателями приложений" width="100%" />
    </td>
  </tr>
</table>

---

## Поддерживаемые протоколы и форматы

| Категория | Поддержка |
| --- | --- |
| **Протоколы** | VLESS (Reality + `mldsa65Verify`, XHTTP с `extra`, ECH, VLESS encryption), VMess, Trojan, Shadowsocks, Hysteria2 (Salamander, `quicParams`), SOCKS, HTTP |
| **Xray `finalmask`** | TCP: `fragment`, `sudoku`, `xmc`; UDP: `salamander`, `sudoku`, `noise`, `udphop`; `header-custom` — только во вставленном тексте |
| **Подписки** | Ссылки (base64 и текст), Xray JSON, sing-box JSON, Clash / Mihomo YAML, SIP008 |
| **Списки правил** | Домены и IPv4 CIDR (текст / Xray), `geosite.dat` / `geoip.dat`, Clash / Mihomo YAML, Surge, sing-box JSON, AdGuard, hosts, профили маршрутизации (JSON) |

---

## Ограничения

- **Только IPv4.** IPv6-трафик устройств продолжает идти через WAN. Вставленные и загружаемые списки правил пропускают IPv6-записи.
- **Без QUIC и ping через VPN-клиент.** UDP/443 и ICMP на слотах VPN-клиентов отбрасываются; браузеры переходят на TCP.
- **Напрямую — тоже через Xray.** Выход **Напрямую** идёт в WAN, но через Xray шлюза, а не в обход него.
- **Шлюз загружает всё через WAN.** Подписки, списки правил и обновления скачиваются напрямую через WAN, а не через прокси.
- **После обновления прошивки нужна переустановка по SSH.** Обновление UniFi OS может остановить sidegate, пока вы не [зарегистрируете его заново](docs/operate.ru.md#после-обновления-прошивки-unifi-os) по SSH.
- **Только автономные шлюзы.** Шлюзы, управляемые внешним контроллером UniFi Network или Cloud Key, не поддерживаются.
- **Лимит 8 VPN-клиентов.** Это ограничение самого UniFi (учитываются и отключённые клиенты). Клиент UniFi OS работает отдельно и в этот лимит не входит.
- **Доступ только для админов.** Владельцы и суперадминистраторы UniFi OS получают полный доступ, включая обновления; остальным ролям доступ закрыт.

---

## Документация

[Установка и обслуживание](docs/operate.ru.md) · [Архитектура](docs/architecture.ru.md)

## Лицензия

[MIT](LICENSE). Релизные сборки включают Xray под лицензией [MPL-2.0](deploy/XRAY-LICENSE).
