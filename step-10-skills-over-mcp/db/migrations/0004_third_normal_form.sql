-- 0004: third normal form (3NF): no fact depends on another non-key column.
--
-- In staging.orders_2nf, the customer's name and city depend on the customer (the email),
-- not on the order: order_no -> customer_email -> name, city. That is why one customer can
-- have two cities (Ayesha Khan does), and why changing a city means updating every order.
-- The same goes for a product's category name. So customers and categories become tables
-- of their own, and orders and products point at them with keys.
--
-- Every table starts with org_id (the company from step 4) and every key and foreign key
-- includes it, so a row can never point at another company's row. unit_price stays on
-- order_items ON PURPOSE: it is the price paid on that day, which must not change when the
-- product's list price does.

CREATE SCHEMA sales;

CREATE TABLE sales.customers (
	org_id text NOT NULL,
	customer_id integer NOT NULL,
	name text NOT NULL CHECK (length(name) > 0),
	email text NOT NULL CHECK (email LIKE '%_@_%'),
	city text NOT NULL,
	PRIMARY KEY (org_id, customer_id),
	UNIQUE (org_id, email)
);

CREATE TABLE sales.categories (
	org_id text NOT NULL,
	category_id integer NOT NULL,
	name text NOT NULL CHECK (length(name) > 0),
	PRIMARY KEY (org_id, category_id),
	UNIQUE (org_id, name)
);

CREATE TABLE sales.products (
	org_id text NOT NULL,
	product_id integer NOT NULL,
	category_id integer NOT NULL,
	name text NOT NULL CHECK (length(name) > 0),
	list_price numeric(10, 2) NOT NULL CHECK (list_price >= 0),
	PRIMARY KEY (org_id, product_id),
	UNIQUE (org_id, name),
	FOREIGN KEY (org_id, category_id) REFERENCES sales.categories (org_id, category_id)
);

CREATE TABLE sales.orders (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	order_no text NOT NULL,
	customer_id integer NOT NULL,
	ordered_on date NOT NULL,
	PRIMARY KEY (org_id, order_id),
	UNIQUE (org_id, order_no),
	FOREIGN KEY (org_id, customer_id) REFERENCES sales.customers (org_id, customer_id)
);

CREATE TABLE sales.order_items (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	product_id integer NOT NULL,
	quantity integer NOT NULL CHECK (quantity > 0),
	-- The price paid on that order, kept on purpose (see the top of this file).
	unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, order_id, product_id),
	FOREIGN KEY (org_id, order_id) REFERENCES sales.orders (org_id, order_id),
	FOREIGN KEY (org_id, product_id) REFERENCES sales.products (org_id, product_id)
);

-- Foreign keys don't create indexes in Postgres, and the tools join through them.
CREATE INDEX orders_customer_idx ON sales.orders (org_id, customer_id);
CREATE INDEX order_items_product_idx ON sales.order_items (org_id, product_id);

-- One row per customer. A customer with several cities keeps the city from their latest order.
INSERT INTO sales.customers (org_id, customer_id, name, email, city)
SELECT org_id, dense_rank() OVER (PARTITION BY org_id ORDER BY customer_email), customer_name, customer_email, customer_city
FROM (
	SELECT DISTINCT ON (org_id, customer_email) org_id, customer_email, customer_name, customer_city
	FROM staging.orders_2nf
	ORDER BY org_id, customer_email, order_date DESC, order_no DESC
) AS latest;

INSERT INTO sales.categories (org_id, category_id, name)
SELECT org_id, dense_rank() OVER (PARTITION BY org_id ORDER BY category), category
FROM (SELECT DISTINCT org_id, category FROM staging.products_2nf) AS c;

-- A product's list price is the price on its most recent sale.
INSERT INTO sales.products (org_id, product_id, category_id, name, list_price)
SELECT p.org_id, dense_rank() OVER (PARTITION BY p.org_id ORDER BY p.product_name), c.category_id, p.product_name, latest.unit_price
FROM staging.products_2nf AS p
JOIN sales.categories AS c ON c.org_id = p.org_id AND c.name = p.category
JOIN LATERAL (
	SELECT i.unit_price
	FROM staging.order_items_2nf AS i
	JOIN staging.orders_2nf AS o ON o.org_id = i.org_id AND o.order_no = i.order_no
	WHERE i.org_id = p.org_id AND i.product_name = p.product_name
	ORDER BY o.order_date DESC, o.order_no DESC
	LIMIT 1
) AS latest ON true;

INSERT INTO sales.orders (org_id, order_id, order_no, customer_id, ordered_on)
SELECT o.org_id, dense_rank() OVER (PARTITION BY o.org_id ORDER BY o.order_no), o.order_no, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN sales.customers AS c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT i.org_id, o.order_id, p.product_id, i.quantity, i.unit_price
FROM staging.order_items_2nf AS i
JOIN sales.orders AS o ON o.org_id = i.org_id AND o.order_no = i.order_no
JOIN sales.products AS p ON p.org_id = i.org_id AND p.name = i.product_name;
