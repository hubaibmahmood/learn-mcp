-- 0003: second normal form (2NF): every fact depends on the WHOLE key.
--
-- The 1NF table's key is (org_id, order_no, product_name), but most columns depend on only
-- part of it:
--   order_date, customer_name, customer_email, customer_city  depend on the order alone
--   category                                                 depends on the product alone
-- Only unit_price (the price paid on that order) and quantity depend on the whole key.
-- Splitting them out means a fact about an order is stored once per order, and a fact
-- about a product once per product.

CREATE TABLE staging.orders_2nf (
	org_id text NOT NULL,
	order_no text NOT NULL,
	order_date date NOT NULL,
	customer_name text NOT NULL,
	customer_email text NOT NULL,
	customer_city text NOT NULL,
	PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.products_2nf (
	org_id text NOT NULL,
	product_name text NOT NULL,
	category text NOT NULL,
	PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_items_2nf (
	org_id text NOT NULL,
	order_no text NOT NULL,
	product_name text NOT NULL,
	quantity integer NOT NULL CHECK (quantity > 0),
	unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, order_no, product_name),
	FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
	FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.flat_sales_1nf;

INSERT INTO staging.products_2nf
SELECT DISTINCT org_id, product_name, category
FROM staging.flat_sales_1nf;

INSERT INTO staging.order_items_2nf
SELECT org_id, order_no, product_name, quantity, unit_price
FROM staging.flat_sales_1nf;
