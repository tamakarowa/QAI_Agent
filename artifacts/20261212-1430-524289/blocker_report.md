# Blocker Report - Мой шкаф

**Источник:** [05. Мой шкаф](https://tminc.atlassian.net/wiki/spaces/SCEN/pages/524289/05.)
**Дата:** 12.12.2026

## Статус на 12.12.2026
Открытых Blocker нет. RR-06 снят ответом Product Owner, решение Quality Gate изменено с FAIL на PASS WITH QUESTIONS. Текст блокирующего замечания ниже сохранен как история ревизии.

## RR-06
**Статус:** Снято 12.12.2026
**Затронутые требования:** REQ-30, REQ-31, REQ-32, REQ-33
**Тип:** Нарушение гайдлайнов платформы
**Источники:** [05. Мой шкаф](https://tminc.atlassian.net/wiki/spaces/SCEN/pages/524289/05.), раздел "Пейвол Premium"; [App Store Review Guidelines](https://developer.apple.com/app-store/review/guidelines/), 3.1.1 In-App Purchase, 3.1.2 Subscriptions; [Google Play Payments policy](https://support.google.com/googleplay/android-developer/answer/10281818); [Google Ads policies](https://support.google.com/google/adspolicy/answer/6020955)
**Почему блокирует фичу:** Пейвол Premium относится к основному сценарию монетизации фичи: он показывается при попытке создать полку сверх лимита Free. Пейвол описан только заголовком, списком преимуществ, кнопкой "Попробовать бесплатно" и кнопкой закрытия. Не указаны цена и период подписки, условия триала и автопродления, способ отмены, механизм восстановления покупок, ссылки на Terms of Use (EULA) и Privacy Policy, а также способ оплаты цифрового контента. По App Store Review Guidelines 3.1.1 и 3.1.2 покупка цифрового контента обязана идти через In-App Purchase, а условия подписки должны быть прозрачны до покупки, иначе сборка будет отклонена на ревью App Store. По Google Play Payments policy подписки в приложении на Google Play обязаны использовать Google Play Billing. Веб-пейвол без раскрытия цены, автопродления и ссылок на Privacy Policy, Terms и контакты не соответствует Google Ads policies. Без ответа нельзя реализовать и протестировать пейвол и ограничение полок целиком
**Возможные трактовки:**
1. Пейвол дополняется ценой, периодом, условиями триала и автопродления, восстановлением покупок и ссылками Terms of Use и Privacy Policy, покупка идет через In-App Purchase на iOS и Google Play Billing на Android
2. Цена и условия подписки показываются на отдельном экране оформления, а на пейволе размещены ссылки на него и обязательные ссылки Terms of Use и Privacy Policy
**Вопрос к Product Owner:** Добавляем в пейвол цену, период, условия триала и автопродления, восстановление покупок и ссылки Terms of Use и Privacy Policy, и подтверждаем оплату через In-App Purchase на iOS и Google Play Billing на Android? Какие цены и периоды подписки Premium?
**Что нужно для разблокировки:** Подтвержденный состав пейвола для iOS, Android и Web с ценой, периодом, условиями триала и автопродления, восстановлением покупок, ссылками на Terms of Use и Privacy Policy и способом оплаты
**Ответ Product Owner от 12.12.2026:** Пейвол дополняется. Premium 4.99 USD в месяц или 39.99 USD в год, триал 7 дней только для новых пользователей, текст об автопродлении и способе отмены, кнопка "Восстановить покупки", ссылки Terms of Use и Privacy Policy. Оплата: In-App Purchase на iOS, Google Play Billing на Android, банковская карта на Web, на Web также контакты. Замечание снято, требования REQ-30..REQ-33 переведены в статус Ready, по ответу добавлены REQ-40..REQ-46
