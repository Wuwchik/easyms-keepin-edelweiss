# EasyMS → Keepin CRM Sync для Render

Готовий проєкт для синхронізації бронювань з EasyMS у Keepin CRM для готелю **Едельвейс**.

## Що робить цей код

- авторизується в EasyMS
- отримує бронювання тільки по `organizationId=698`
- створює угоду в Keepin CRM на етапі **Бронювання**
- передає: ПІБ гостя, телефон, email, готель, дати, категорію, джерело, тариф, посилання на бронювання, коментар, дату створення, ID бронювання, суму бронювання, суму за ніч, передоплату
- при появі передоплати переводить угоду на етап **Гарантоване бронювання** і створює платіж
- при `checkedIn` переводить угоду на етап **Заїзд**
- при `checkedOut` переводить угоду на етап **Виїзд**
- зберігає стан у `data/state.json`, щоб не дублювати угоди і платежі на кожному циклі

## Важливий нюанс

Якщо в одній адмінці EasyMS кілька готелів — це не проблема. Скрипт працює тільки з тим готелем, чий `organizationId` вказаний у `.env`.

## Локальний запуск

1. Встанови Node.js 18+
2. Скопіюй `.env.example` в `.env`
3. Заповни `EASYMS_EMAIL`, `EASYMS_PASSWORD`, `KEEPIN_API_KEY`
4. У терміналі запусти:

```bash
npm install
npm start
```

## Деплой на Render

### Варіант через GitHub

1. Створи новий репозиторій у GitHub
2. Завантаж у нього всі файли цього проєкту
3. У Render натисни **New +** → **Blueprint**
4. Вибери репозиторій
5. Render прочитає `render.yaml`
6. В Environment додай секретні змінні:
   - `EASYMS_EMAIL`
   - `EASYMS_PASSWORD`
   - `KEEPIN_API_KEY`
   - `KEEPIN_PURSE_ID` — опційно
7. Натисни Deploy

### Варіант через Worker

1. У Render натисни **New +** → **Background Worker**
2. Підключи GitHub репозиторій
3. Build command:

```bash
npm install
```

4. Start command:

```bash
npm start
```

5. Додай усі змінні з `.env.example` у Environment

## Які значення вже закладені

- `EASYMS_ORGANIZATION_ID=698`
- `HOTEL_NAME=Готель Едельвейс`
- `KEEPIN_FUNNEL_ID=1`
- `KEEPIN_STAGE_BOOKING_ID=2`
- `KEEPIN_STAGE_GUARANTEED_ID=3`
- `KEEPIN_STAGE_CHECKEDIN_ID=4`
- `KEEPIN_STAGE_CHECKEDOUT_ID=5`

## Що треба заповнити вручну

- `EASYMS_EMAIL`
- `EASYMS_PASSWORD`
- `KEEPIN_API_KEY`
- `KEEPIN_PURSE_ID` — лише якщо хочеш задати гаманець явно

## Що ще варто знати

- на Render Free локальний файл `data/state.json` не є ідеально постійним сховищем при повному перевиділенні інстансу
- для старту і тесту це нормально
- для бойового режиму краще перейти на VPS або зовнішню БД

## Поточні обмеження

- цей код робить синхронізацію **EasyMS → Keepin CRM**
- зворотна синхронізація **Keepin → EasyMS** тут ще не реалізована
- якщо в одному бронюванні кілька номерів, зараз береться перший номер `rooms[0]`
