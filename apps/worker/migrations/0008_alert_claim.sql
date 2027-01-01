-- One sender at a time: an alert is claimed until this time before it is sent, so the run and the
-- morning check can't both send it. A claim that was cut off runs out and the next sender takes it.
-- From now on sent_to also grows as each destination gets the alert, before sent_at is set.
ALTER TABLE alert ADD COLUMN sending_until INTEGER;
