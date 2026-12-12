# Blocker Report - Мой шкаф (05. Мой шкаф)

Статус: Blocker снят ответом Product Owner. Активных Blocker нет, решение Quality Gate изменено с FAIL на PASS WITH QUESTIONS. Файл оставлен для истории, повторный blocker_report не требуется.

## RR-02 - закрыт

**Затронутые требования:** REQ-30, REQ-31, REQ-32, REQ-33 (раздел "Пейвол Premium")

**Тип:** Нарушение гайдлайнов платформы

**Источники:**
- [05. Мой шкаф → Пейвол Premium](https://tminc.atlassian.net/wiki/spaces/SCEN/pages/524289/05.)
- [App Store Review Guidelines 3.1.2 Subscriptions](https://developer.apple.com/app-store/review/guidelines/)
- [Google Play Payments policy](https://support.google.com/googleplay/android-developer/answer/10281818)
- [Google Ads Misrepresentation - Dishonest pricing practices](https://support.google.com/adspolicy/answer/6020955)

**Причина блокировки:**
Пейвол Premium - основной сценарий монетизации фичи (показывается при попытке создать полку сверх лимита Free). В требованиях он содержал только заголовок, список преимуществ, кнопку "Попробовать бесплатно" и кнопку закрытия. Не были заданы обязательные по гайдлайнам сведения и элементы: цена и период подписки, длительность пробного периода и условия автопродления, кнопка "Восстановить покупки", ссылки на Terms of Use и Privacy Policy.

**Ответ Product Owner:**
Пейвол: Premium 4.99 USD в месяц или 39.99 USD в год, триал 7 дней только для новых пользователей, текст об автопродлении и способе отмены, кнопка "Восстановить покупки", ссылки Terms of Use и Privacy Policy. Оплата: In-App Purchase на iOS, Google Play Billing на Android, банковская карта на Web. На Web также показываем контакты.

**Результат:**
Состав пейвола соответствует гайдлайнам iOS, Android и Web. Замечание RR-02 переведено в state "closed", строки гайдлайнов по всем платформам переведены в "compliant". Требования REQ-30, REQ-32, REQ-33 переведены в статус Ready, REQ-31 - в Ready with notes (остается открытое Minor-замечание RR-08 о составе списка преимуществ).
