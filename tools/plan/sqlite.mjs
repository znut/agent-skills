import { Database } from "bun:sqlite"

export function sqliteSql(path) {
	const db = new Database(path, { create: true, strict: true })
	db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000")
	return {
		exec: async (ddl) => db.exec(ddl),
		all: async (sql, params = []) => db.query(sql).all(...params),
		batch: async (stmts) =>
			db.transaction(() => {
				for (const [sql, params] of stmts) db.query(sql).run(...params)
			})(),
		close: () => db.close(),
	}
}
