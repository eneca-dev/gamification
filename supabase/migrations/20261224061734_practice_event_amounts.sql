-- Согласованные суммы: 30 💎 автору одобренной карточки, 20 💎 одобрившему чужую
UPDATE gamification_event_types
   SET coins = 30, name = 'Карточка практики одобрена'
 WHERE key = 'practice_created';

UPDATE gamification_event_types
   SET coins = 20, name = 'Одобрение чужой карточки практики'
 WHERE key = 'practice_approved';
