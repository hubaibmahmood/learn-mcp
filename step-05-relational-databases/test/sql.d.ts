// Lets a test import a .sql file as text (Vite's ?raw suffix).
declare module "*.sql?raw" {
	const sql: string;
	export default sql;
}
