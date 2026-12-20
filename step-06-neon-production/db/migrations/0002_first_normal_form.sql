-- 0002: first normal form (1NF): one value per cell, no repeating groups.
--
-- What breaks the rule in staging.flat_sales: on a few rows the product, category, price
-- and quantity cells each hold several values separated by "; ". A query cannot total or
-- join a cell like that. The fix: one row per product on an order, with typed columns.
--
-- The key is now (org_id, order_no, product_name): a product appears once per order.

CREATE TABLE staging.flat_sales_1nf (
	org_id text NOT NULL,
	order_no text NOT NULL,
	order_date date NOT NULL,
	customer_name text NOT NULL,
	customer_email text NOT NULL,
	customer_city text NOT NULL,
	product_name text NOT NULL,
	category text NOT NULL,
	unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
	quantity integer NOT NULL CHECK (quantity > 0),
	PRIMARY KEY (org_id, order_no, product_name)
);

INSERT INTO staging.flat_sales_1nf
SELECT f.org_id, f.order_no, f.order_date::date, f.customer_name, f.customer_email, f.customer_city,
	u.product_name, u.category, u.unit_price::numeric, u.quantity::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
	string_to_array(f.product_name, '; '),
	string_to_array(f.category, '; '),
	string_to_array(f.unit_price, '; '),
	string_to_array(f.quantity, '; ')
) AS u(product_name, category, unit_price, quantity);
