-- Three anomalies in staging.flat_sales (the messy spreadsheet from migration 0001).
-- Safe to run on any branch: every change is inside BEGIN ... ROLLBACK, so nothing is kept.
-- Run it in the Neon SQL Editor (on your dev branch), or: psql "$MIGRATE_DATABASE_URL" -f db/demo/flat-sales-anomalies.sql

-- 1. UPDATE ANOMALY: one customer, two cities. Ayesha Khan's city is typed differently on some rows.
SELECT customer_city, count(*) AS rows
FROM staging.flat_sales WHERE org_id = 'org_demo' AND customer_email = 'ayesha@example.com'
GROUP BY customer_city ORDER BY customer_city;

-- Updating "her city" on one row leaves the others behind, so now she has THREE cities.
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Hyderabad'
WHERE org_id = 'org_demo' AND customer_email = 'ayesha@example.com' AND order_no = 'SO-0012';
SELECT customer_city, count(*) AS rows
FROM staging.flat_sales WHERE org_id = 'org_demo' AND customer_email = 'ayesha@example.com'
GROUP BY customer_city ORDER BY customer_city;
ROLLBACK;

-- 2. INSERT ANOMALY: a product that nobody has ordered yet cannot be stored. Every row is an order line,
--    so a new product needs an order. This fails because order_no is required...
BEGIN;
INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
VALUES ('org_demo', NULL, '', '', '', '', 'Gaming Chair', 'Office', '199.00', '0');
ROLLBACK;
-- ...and the workaround is a made-up order, which adds a fake order to every count (120 real orders become 121).
BEGIN;
INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
VALUES ('org_demo', 'NONE', '1970-01-01', '(none)', '(none)', '(none)', 'Gaming Chair', 'Office', '199.00', '0');
SELECT count(DISTINCT order_no) AS orders_now FROM staging.flat_sales WHERE org_id = 'org_demo';
ROLLBACK;

-- 3. DELETE ANOMALY: the customer exists only inside their order lines. Delete the orders and the customer is gone.
SELECT customer_name, customer_email, customer_city, count(*) AS rows
FROM staging.flat_sales WHERE customer_email = 'laiba@example.com' GROUP BY 1, 2, 3;
BEGIN;
DELETE FROM staging.flat_sales WHERE customer_email = 'laiba@example.com';
SELECT count(*) AS rows_that_still_mention_laiba FROM staging.flat_sales WHERE customer_email = 'laiba@example.com';
ROLLBACK;

-- And the several-products-in-one-cell rows (1NF problem): you cannot total or join "18.00; 27.00".
SELECT order_no, product_name, unit_price, quantity FROM staging.flat_sales WHERE product_name LIKE '%; %' ORDER BY order_no;
