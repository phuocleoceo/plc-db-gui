import { describe, expect, it } from "vitest";
import {
  buildConnectionUri,
  buildSqlTemplate,
  buildSwitchContextSql,
  extractSqlParameters,
  inferColumnTypesFromSamples,
  parseExplainPlan,
  substituteSqlParameters,
} from "./sqlHelpers";

describe("sqlHelpers", () => {
  it("extracts SQL parameters while ignoring strings, comments, and postgres casts", () => {
    const sql = `
      -- :ignored_comment
      SELECT id::text, ':not_a_param'
      FROM users
      WHERE id = :user_id AND tenant = @tenant_id AND role = $1 AND other = :user_id
      /* @ignored_block */
    `;
    expect(extractSqlParameters(sql)).toEqual([":user_id", "@tenant_id", "$1"]);
  });

  it("substitutes SQL parameters safely", () => {
    const sql = "SELECT * FROM users WHERE id = :id AND name = :name AND active = :active AND note = :note";
    const result = substituteSqlParameters(sql, {
      ":id": "42",
      ":name": "O'Brien",
      ":active": "true",
      ":note": "",
    });
    expect(result).toBe(
      "SELECT * FROM users WHERE id = 42 AND name = 'O''Brien' AND active = TRUE AND note = NULL",
    );
  });

  it("parses explain plans and flags full table scans", () => {
    const plan = `
Hash Join  (cost=1.05..25.10 rows=100 width=64) (actual time=0.12..1.45 rows=80 loops=1)
  Hash Cond: (o.user_id = u.id)
  ->  Seq Scan on orders o  (cost=0.00..20.00 rows=1000 width=32)
        Filter: (total > 100)
  ->  Index Scan using users_pkey on users u  (cost=0.00..4.00 rows=10 width=32)
`;
    const nodes = parseExplainPlan(plan);
    expect(nodes).toHaveLength(3);
    expect(nodes[0].details).toContain("Hash Cond: (o.user_id = u.id)");
    expect(nodes[1].isWarning).toBe(true);
    expect(nodes[1].details).toContain("Filter: (total > 100)");
    expect(nodes[2].isWarning).toBe(false);
  });

  it("infers column types from CSV sample rows", () => {
    const types = inferColumnTypesFromSamples(
      ["id", "price", "active", "created_date", "name"],
      [
        ["1", "19.99", "true", "2025-01-15", "Alice"],
        ["2", "5.50", "false", "2025-02-20", "Bob"],
      ],
      "postgres",
    );
    expect(types).toEqual(["INTEGER", "NUMERIC(18,4)", "BOOLEAN", "DATE", "VARCHAR(255)"]);
  });

  it("builds dialect-aware SQL templates and context switch statements", () => {
    const sel = buildSqlTemplate("select", "mySql", "shop", "orders", null);
    expect(sel).toContain("FROM `shop`.`orders`");
    expect(buildSwitchContextSql("postgres", "analytics", "schema")).toBe(
      'SET search_path TO "analytics";',
    );
    expect(buildSwitchContextSql("mySql", "app", "schema")).toBe("USE `app`;");
  });

  it("builds connection URI without passwords", () => {
    const uri = buildConnectionUri({
      id: "1",
      name: "Prod",
      engine: "postgres",
      host: "db.example.com",
      port: 5432,
      username: "admin",
      password: "secret",
      hasPassword: true,
      database: "analytics",
      ssl: { mode: "require", acceptInvalidCerts: false },
      environment: "prod",
      readOnly: true,
      createdAt: "",
      updatedAt: "",
    });
    expect(uri).toBe("postgresql://admin@db.example.com:5432/analytics");
    expect(uri).not.toContain("secret");
  });
});
