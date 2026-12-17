Live MCP URL: https://learn-mcp-step-05.hubaib.workers.dev/mcp

# Step 05 notes: from a messy spreadsheet to third normal form

## Running it

One time, in this folder:

```bash
npm install
cp .dev.vars.example .dev.vars   # then fill in BETTER_AUTH_SECRET and DATABASE_URL (the Neon dev branch string)
cp .db.env.example .db.env       # then fill in MIGRATE_DATABASE_URL (the owner string of the branch to migrate)
```

Set up the database (run on the dev branch first, then on `step-05`):

```bash
npm run db:migrate                     # applies db/migrations/*.sql in order and records them
npm run db:seed -- <your company id>   # copies the demo sales into your company (whoami shows your id)
```

Run the server and test it:

```bash
npm run dev          # the Worker at http://localhost:8787/mcp, using .dev.vars
npm run typecheck    # TypeScript check
npm test             # creates its own Postgres database, migrates it, drops it afterwards
```

Point the MCP Inspector (or a connector) at `http://localhost:8787/mcp` and sign in. The tools are `describe_schema`, `answer_business_question`, `compare_designs`, `whoami` and `list_company_members`.

Deploy (only when you decide to):

```bash
npx cf workers secrets update DATABASE_URL   # paste the step-05 branch connection string at the prompt
npm run deploy                               # https://learn-mcp-step-05.hubaib.workers.dev/mcp
```

`npm test` needs a Postgres it can create databases on: a local one at `postgres://postgres@127.0.0.1:5432/postgres`, or any server named in `TEST_DATABASE_ADMIN_URL`.

## How the data is organized

D1 still holds only sign-in data. The business data lives in Neon Postgres, in two schemas:

- `staging`: the old flat spreadsheet and the steps on the way (kept so you can compare).
- `sales`: the final design, one fact in one place.

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "unique per company"
        text city
    }
    categories {
        text org_id PK
        int category_id PK
        text name
    }
    products {
        text org_id PK
        int product_id PK
        int category_id FK
        text name
        numeric list_price
    }
    orders {
        text org_id PK
        int order_id PK
        text order_no
        int customer_id FK
        date ordered_on
    }
    order_items {
        text org_id PK
        int order_id PK
        int product_id PK
        int quantity
        numeric unit_price "price paid, kept on purpose"
    }
```

Every key and foreign key includes `org_id` (the company from step 4), so a row can never point at another company's row. The tools only ever filter by the signed-in company.

## The walkthrough, one migration per step

| Migration | Rule | What was wrong | Fix |
| --- | --- | --- | --- |
| `0001` | none yet | A year of sales in one text table. The customer and the product are repeated on every row. Four rows put several products in one cell. Ayesha Khan appears with two cities. | `staging.flat_sales` |
| `0002` | 1NF: one value per cell | `product_name`, `category`, `unit_price` and `quantity` hold "A; B" in some cells, so you can't total or join them. | `staging.flat_sales_1nf`: one row per product on an order, typed columns, key `(org_id, order_no, product_name)` |
| `0003` | 2NF: every fact depends on the whole key | The order's date and customer depend only on `order_no`. The category depends only on the product. | `orders_2nf`, `products_2nf`, `order_items_2nf` |
| `0004` | 3NF: no fact depends on another non-key column | The customer's name and city depend on the customer, not on the order (`order_no -> email -> city`). A category's name is a fact about the category. | `sales.customers`, `categories`, `products`, `orders`, `order_items` |

`unit_price` stays on `order_items` on purpose: it is the price paid that day. If it lived only on `products`, raising a price would rewrite last year's revenue.

## The anomalies in the flat table (try them in `compare_designs`)

- **Update anomaly:** change Ayesha's city on one row and her other rows still say the old one. That is how she ended up in two cities.
- **Insert anomaly:** a new product can't be stored until someone orders it, because every row is an order line.
- **Delete anomaly:** delete the only order line of a product and the product is gone too.



## Reflections

What I learned: What is 1NF, 2NF and 3NF and how normalization is done.

What was hard and how I got past it: The first deploy of a brand-new Worker refused with "required secrets have not been set", and secrets update command said the Worker doesn't exist. So, I fixed this by using secrets file and passing it along with the command

What I will learn next: I will read about how a foreign key blocks a bad insert.
