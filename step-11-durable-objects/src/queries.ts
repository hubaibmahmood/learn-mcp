// The ten business questions the model can ask. Each one is FIXED SQL written here, never SQL from
// the model: the model picks a name and a row limit, nothing else. Every query takes the same two
// parameters, $1 = the caller's company (from the verified token) and $2 = the row limit, and every
// table in it is filtered by org_id.
//
// Revenue is quantity x unit_price on order_items: the price actually paid on each order.

export const QUESTION_NAMES = [
	"monthly_revenue",
	"revenue_by_quarter",
	"top_products_by_revenue",
	"top_products_by_units",
	"best_customers",
	"revenue_by_category",
	"revenue_by_city",
	"average_order_value",
	"repeat_customers",
	"products_never_ordered",
] as const;
export type QuestionName = (typeof QUESTION_NAMES)[number];

export const QUESTIONS: Record<QuestionName, { description: string; sql: string }> = {
	monthly_revenue: {
		description: "Revenue and number of orders for each month, oldest first.",
		sql: `SELECT to_char(date_trunc('month', o.ordered_on), 'YYYY-MM') AS month,
				count(DISTINCT o.order_id)::int AS orders,
				sum(i.quantity * i.unit_price)::float8 AS revenue
			FROM sales.orders o JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY 1 ORDER BY 1 LIMIT $2`,
	},
	revenue_by_quarter: {
		description: "Revenue for each calendar quarter, oldest first.",
		sql: `SELECT to_char(date_trunc('quarter', o.ordered_on), 'YYYY"-Q"Q') AS quarter,
				sum(i.quantity * i.unit_price)::float8 AS revenue
			FROM sales.orders o JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY 1 ORDER BY 1 LIMIT $2`,
	},
	top_products_by_revenue: {
		description: "The products that earned the most revenue, best first.",
		sql: `SELECT p.name AS product, c.name AS category, sum(i.quantity * i.unit_price)::float8 AS revenue
			FROM sales.order_items i
			JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
			WHERE i.org_id = $1
			GROUP BY p.product_id, p.name, c.name ORDER BY revenue DESC, p.name LIMIT $2`,
	},
	top_products_by_units: {
		description: "The products that sold the most units, best first.",
		sql: `SELECT p.name AS product, sum(i.quantity)::int AS units
			FROM sales.order_items i
			JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			WHERE i.org_id = $1
			GROUP BY p.product_id, p.name ORDER BY units DESC, p.name LIMIT $2`,
	},
	best_customers: {
		description: "The customers who spent the most, with their city and number of orders, best first.",
		sql: `SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders,
				sum(i.quantity * i.unit_price)::float8 AS spent
			FROM sales.customers cu
			JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
			JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
			WHERE cu.org_id = $1
			GROUP BY cu.customer_id, cu.name, cu.city ORDER BY spent DESC, cu.name LIMIT $2`,
	},
	revenue_by_category: {
		description: "Revenue for each product category, best first.",
		sql: `SELECT c.name AS category, sum(i.quantity * i.unit_price)::float8 AS revenue
			FROM sales.order_items i
			JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
			WHERE i.org_id = $1
			GROUP BY c.category_id, c.name ORDER BY revenue DESC, c.name LIMIT $2`,
	},
	revenue_by_city: {
		description: "Revenue for each customer city, best first.",
		sql: `SELECT cu.city, sum(i.quantity * i.unit_price)::float8 AS revenue
			FROM sales.customers cu
			JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
			JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
			WHERE cu.org_id = $1
			GROUP BY cu.city ORDER BY revenue DESC, cu.city LIMIT $2`,
	},
	average_order_value: {
		description: "The average value of an order, plus the number of orders and the total revenue (one row).",
		sql: `SELECT count(*)::int AS orders, sum(total)::float8 AS revenue, round(avg(total), 2)::float8 AS average_order_value
			FROM (
				SELECT sum(i.quantity * i.unit_price) AS total
				FROM sales.orders o JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
				WHERE o.org_id = $1 GROUP BY o.order_id
			) AS per_order
			LIMIT $2`,
	},
	repeat_customers: {
		description: "Customers who ordered more than once, with their number of orders and first and last order dates, most orders first.",
		sql: `SELECT cu.name AS customer, count(*)::int AS orders,
				to_char(min(o.ordered_on), 'YYYY-MM-DD') AS first_order, to_char(max(o.ordered_on), 'YYYY-MM-DD') AS last_order
			FROM sales.customers cu JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
			WHERE cu.org_id = $1
			GROUP BY cu.customer_id, cu.name HAVING count(*) > 1 ORDER BY orders DESC, cu.name LIMIT $2`,
	},
	products_never_ordered: {
		description: "Products in the catalog that no order contains.",
		sql: `SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
			FROM sales.products p
			JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
			WHERE p.org_id = $1
			AND NOT EXISTS (SELECT 1 FROM sales.order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)
			ORDER BY p.name LIMIT $2`,
	},
};

// The same three questions asked of the flat table (staging.flat_sales_1nf), for compare_designs.
// It is the OLD design, so it groups by the text in each row: that is exactly what goes wrong.
export const FLAT_QUESTION_NAMES = ["best_customers", "revenue_by_city", "revenue_by_category"] as const;
export type FlatQuestionName = (typeof FLAT_QUESTION_NAMES)[number];

export const FLAT_QUESTIONS: Record<FlatQuestionName, string> = {
	best_customers: `SELECT customer_name AS customer, customer_city AS city, count(DISTINCT order_no)::int AS orders,
			sum(quantity * unit_price)::float8 AS spent
		FROM staging.flat_sales_1nf WHERE org_id = $1
		GROUP BY customer_name, customer_city ORDER BY spent DESC, customer_name LIMIT $2`,
	revenue_by_city: `SELECT customer_city AS city, sum(quantity * unit_price)::float8 AS revenue
		FROM staging.flat_sales_1nf WHERE org_id = $1
		GROUP BY customer_city ORDER BY revenue DESC, customer_city LIMIT $2`,
	revenue_by_category: `SELECT category, sum(quantity * unit_price)::float8 AS revenue
		FROM staging.flat_sales_1nf WHERE org_id = $1
		GROUP BY category ORDER BY revenue DESC, category LIMIT $2`,
};

// Facts the flat design stores more than once, so they can disagree.
export const ANOMALY_SQL = {
	customersWithSeveralCities: `SELECT customer_email AS email, array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
		FROM staging.flat_sales_1nf WHERE org_id = $1
		GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1 ORDER BY customer_email LIMIT 20`,
	// Rows of the ORIGINAL spreadsheet that put several products in one cell.
	multiProductRows: `SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%; %'`,
	// The same customer repeated on this many rows, so renaming them means updating all of them.
	rowsPerCustomer: `SELECT round(count(*)::numeric / NULLIF(count(DISTINCT customer_email), 0), 1)::float8 AS rows_per_customer
		FROM staging.flat_sales_1nf WHERE org_id = $1`,
} as const;

// ---------------------------------------------------------------------------------------------
// The list and summary tools. The ten fixed questions above have no date range or paging, so these
// are written for the tools; they use the same joins and the same definition of revenue
// (quantity x unit_price on order_items). Still FIXED SQL: the model's choices arrive only as bind
// parameters, never as text in the query. $1 is always the caller's company.

// One row per order, newest first. $2/$3 = first/last day, $4 = customer text, $5 = product text,
// $6/$7 = the order the previous page ended on (its date and id), $8 = rows to fetch.
export const LIST_ORDERS_SQL = `SELECT o.order_id, o.order_no, to_char(o.ordered_on, 'YYYY-MM-DD') AS ordered_on,
		cu.name AS customer, cu.city, count(*)::int AS items, sum(i.quantity * i.unit_price)::float8 AS total,
		json_agg(json_build_object('product', pr.name, 'quantity', i.quantity) ORDER BY pr.name) AS lines
	FROM sales.orders o
	JOIN sales.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
	JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
	JOIN sales.products pr ON pr.org_id = i.org_id AND pr.product_id = i.product_id
	WHERE o.org_id = $1
		AND ($2::date IS NULL OR o.ordered_on >= $2::date)
		AND ($3::date IS NULL OR o.ordered_on <= $3::date)
		AND ($4::text IS NULL OR cu.name ILIKE '%' || $4 || '%' OR cu.email ILIKE $4)
		AND ($5::text IS NULL OR EXISTS (
			SELECT 1 FROM sales.order_items i2
			JOIN sales.products p ON p.org_id = i2.org_id AND p.product_id = i2.product_id
			WHERE i2.org_id = o.org_id AND i2.order_id = o.order_id AND p.name ILIKE '%' || $5 || '%'))
		AND ($6::date IS NULL OR (o.ordered_on, o.order_id) < ($6::date, $7::int))
	GROUP BY o.order_id, o.order_no, o.ordered_on, cu.customer_id, cu.name, cu.city
	ORDER BY o.ordered_on DESC, o.order_id DESC
	LIMIT $8`;

export const SUMMARY_BY = ["month", "product", "customer"] as const;
export type SummaryBy = (typeof SUMMARY_BY)[number];

// $2/$3 = first/last day, $4 = groups to fetch. Every row: the group, its orders, units and revenue.
const SUMMARY_FROM = `FROM sales.orders o
	JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
	JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
	JOIN sales.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
	WHERE o.org_id = $1 AND ($2::date IS NULL OR o.ordered_on >= $2::date) AND ($3::date IS NULL OR o.ordered_on <= $3::date)`;
const SUMMARY_MEASURES = `count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price)::float8 AS revenue`;

export const SUMMARY_SQL: Record<SummaryBy, string> = {
	month: `SELECT to_char(date_trunc('month', o.ordered_on), 'YYYY-MM') AS month, ${SUMMARY_MEASURES} ${SUMMARY_FROM}
		GROUP BY 1 ORDER BY 1 DESC LIMIT $4`,
	product: `SELECT p.name AS product, ${SUMMARY_MEASURES} ${SUMMARY_FROM}
		GROUP BY p.product_id, p.name ORDER BY revenue DESC, p.name LIMIT $4`,
	customer: `SELECT cu.name AS customer, ${SUMMARY_MEASURES} ${SUMMARY_FROM}
		GROUP BY cu.customer_id, cu.name ORDER BY revenue DESC, cu.name LIMIT $4`,
};

// The same range as one row, so the model can say "in total" without adding up the groups itself.
export const SUMMARY_TOTAL_SQL = `SELECT ${SUMMARY_MEASURES} ${SUMMARY_FROM}`;

// The pick lists of the order form (src/order-form.ts): the company's customers and products, one more than the cap so the tool can say there are more.
export const FORM_CUSTOMERS_SQL = `SELECT name, email FROM sales.customers WHERE org_id = $1 ORDER BY name, email LIMIT $2`;
export const FORM_PRODUCTS_SQL = `SELECT name, list_price::float8 AS price FROM sales.products WHERE org_id = $1 ORDER BY name LIMIT $2`;
