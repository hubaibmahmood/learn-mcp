-- 0001: the messy spreadsheet.
--
-- A year of sales as a company would first hand it to you: one row per order line, every
-- cell stored as text (a spreadsheet import has no types), the customer's details and the
-- product's details repeated on every row, and a few rows that cram several products into
-- one cell ("Mouse; Keyboard"). Nothing here is designed. The next migrations fix it one
-- normal form at a time.
--
-- The rows belong to the demo company `org_demo` (the company is the tenant from step 4).
-- db/seed.ts copies them to your own company so you see them when you sign in.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
	row_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	org_id text NOT NULL,
	order_no text NOT NULL,
	order_date text NOT NULL,
	customer_name text NOT NULL,
	customer_email text NOT NULL,
	customer_city text NOT NULL,
	product_name text NOT NULL,
	category text NOT NULL,
	unit_price text NOT NULL,
	quantity text NOT NULL
);

WITH
cust (i, name, email, city) AS (VALUES
	(1,  'Ayesha Khan',   'ayesha@example.com',  'Karachi'),
	(2,  'Bilal Ahmed',   'bilal@example.com',   'Lahore'),
	(3,  'Chaudhry Traders', 'chaudhry@example.com', 'Faisalabad'),
	(4,  'Dania Malik',   'dania@example.com',   'Islamabad'),
	(5,  'Eman Stores',   'eman@example.com',    'Karachi'),
	(6,  'Farhan Ali',    'farhan@example.com',  'Multan'),
	(7,  'Gul Electronics', 'gul@example.com',   'Peshawar'),
	(8,  'Hina Siddiqui', 'hina@example.com',    'Lahore'),
	(9,  'Imran Wholesale', 'imran@example.com', 'Karachi'),
	(10, 'Javeria Noor',  'javeria@example.com', 'Islamabad'),
	(11, 'Karim Brothers', 'karim@example.com',  'Quetta'),
	(12, 'Laiba Office Supplies', 'laiba@example.com', 'Lahore')
),
prod (i, name, category, price) AS (VALUES
	(1,  'Wireless Mouse',      'Accessories', 18.00),
	(2,  'Mechanical Keyboard', 'Accessories', 54.00),
	(3,  'USB-C Hub',           'Accessories', 32.50),
	(4,  'Laptop Stand',        'Accessories', 27.00),
	(5,  'Laptop 14 inch',      'Computers',   620.00),
	(6,  'Desktop Mini PC',     'Computers',   410.00),
	(7,  'Monitor 24 inch',     'Computers',   170.00),
	(8,  'Webcam HD',           'Computers',   45.00),
	(9,  'Bluetooth Speaker',   'Audio',       38.00),
	(10, 'Noise-Cancelling Headphones', 'Audio', 120.00),
	(11, 'Studio Microphone',   'Audio',       89.00),
	(12, 'Earbuds',             'Audio',       24.00),
	(13, 'Office Chair',        'Office',      140.00),
	(14, 'Standing Desk',       'Office',      330.00),
	(15, 'Notebook Pack',       'Office',      6.50),
	(16, 'Desk Lamp',           'Office',      21.00)
),
-- 120 orders spread over 2025. Order o belongs to customer ((o*7) mod 12)+1, so every
-- customer has ten orders. Every 25th order has at least two lines.
ord AS (
	SELECT o,
		((o * 7) % 12) + 1 AS c,
		DATE '2025-01-01' + ((o * 37) % 365) AS d,
		GREATEST(1 + o % 3, CASE WHEN o % 25 = 0 THEN 2 ELSE 1 END) AS n
	FROM generate_series(1, 120) AS o
),
line AS (
	SELECT ord.o, ord.c, ord.d, l,
		((ord.o * 5 + l * 3) % 16) + 1 AS p,
		1 + (ord.o + l) % 4 AS q
	FROM ord CROSS JOIN generate_series(1, 3) AS l
	WHERE l <= ord.n
),
-- From July some products cost 5% more, so the price paid differs from the list price.
priced AS (
	SELECT line.o, line.l, line.d, line.c, line.q,
		cust.name AS cname, cust.email AS cemail,
		-- Ayesha Khan's city is typed differently on three orders: one customer, two cities.
		CASE WHEN line.c = 1 AND line.o % 36 = 0 THEN 'Lahore' ELSE cust.city END AS ccity,
		prod.name AS pname, prod.category AS pcat,
		round(prod.price * CASE WHEN line.d >= DATE '2025-07-01' AND prod.i % 3 = 0 THEN 1.05 ELSE 1 END, 2) AS price
	FROM line
	JOIN cust ON cust.i = line.c
	JOIN prod ON prod.i = line.p
)
INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
SELECT 'org_demo', 'SO-' || lpad(o::text, 4, '0'), d::text, cname, cemail, ccity, pname, pcat, price::text, q::text
FROM priced
WHERE NOT (o % 25 = 0 AND l <= 2)
UNION ALL
-- The cram-several-products-in-one-cell rows: the first two lines of every 25th order.
SELECT 'org_demo', 'SO-' || lpad(o::text, 4, '0'), d::text, cname, cemail, ccity,
	string_agg(pname, '; ' ORDER BY l), string_agg(pcat, '; ' ORDER BY l),
	string_agg(price::text, '; ' ORDER BY l), string_agg(q::text, '; ' ORDER BY l)
FROM priced
WHERE o % 25 = 0 AND l <= 2
GROUP BY o, d, cname, cemail, ccity;
