import { describe, expect, it } from "vitest";
import type { TableStructure } from "../lib/bindings";
import { buildDiagramModel } from "./adapter";
import { toDbml, toMermaid } from "./export";
import { buildEdges, edgeMarkers, getBounds } from "./geometry";
import { autoLayout, buildNodes, placeNewTables } from "./layout";

function makeUsers(): TableStructure {
  return {
    schema: "public",
    name: "users",
    kind: "table",
    comment: "Application users",
    columns: [
      {
        name: "id",
        dataType: "bigint",
        nullable: false,
        defaultValue: "nextval('users_id_seq')",
        isPrimaryKey: true,
        isAutoIncrement: true,
        comment: "Surrogate user identifier",
        ordinalPosition: 1,
      },
      {
        name: "email",
        dataType: "varchar(255)",
        nullable: false,
        defaultValue: null,
        isPrimaryKey: false,
        isAutoIncrement: false,
        comment: "Login email",
        ordinalPosition: 2,
      },
      {
        name: "deleted_email",
        dataType: "varchar(255)",
        nullable: true,
        defaultValue: null,
        isPrimaryKey: false,
        isAutoIncrement: false,
        comment: null,
        ordinalPosition: 3,
      },
      {
        name: "manager_id",
        dataType: "bigint",
        nullable: true,
        defaultValue: null,
        isPrimaryKey: false,
        isAutoIncrement: false,
        comment: "Self-referencing manager",
        ordinalPosition: 4,
      },
    ],
    primaryKey: { name: "users_pkey", columns: ["id"] },
    foreignKeys: [
      {
        name: "fk_users_manager",
        columns: ["manager_id"],
        refSchema: "public",
        refTable: "users",
        refColumns: ["id"],
        onUpdate: null,
        onDelete: "SET NULL",
      },
    ],
    indexes: [
      {
        name: "users_email_uniq",
        columns: ["email"],
        isUnique: true,
        isPrimary: false,
        isPartial: false,
      },
      {
        name: "users_deleted_email_partial",
        columns: ["deleted_email"],
        isUnique: true,
        isPrimary: false,
        isPartial: true,
      },
    ],
    uniqueConstraints: [],
    triggers: [],
  };
}

function makeProfiles(): TableStructure {
  return {
    schema: "public",
    name: "profiles",
    kind: "table",
    comment: null,
    columns: [
      {
        name: "user_id",
        dataType: "bigint",
        nullable: false,
        defaultValue: null,
        isPrimaryKey: true,
        isAutoIncrement: false,
        comment: null,
        ordinalPosition: 1,
      },
      {
        name: "bio",
        dataType: "text",
        nullable: true,
        defaultValue: null,
        isPrimaryKey: false,
        isAutoIncrement: false,
        comment: 'Short "about" bio',
        ordinalPosition: 2,
      },
    ],
    primaryKey: { name: "profiles_pkey", columns: ["user_id"] },
    foreignKeys: [
      {
        name: "fk_profiles_user",
        columns: ["user_id"],
        refSchema: "public",
        refTable: "users",
        refColumns: ["id"],
        onUpdate: null,
        onDelete: "CASCADE",
      },
    ],
    indexes: [],
    uniqueConstraints: [],
    triggers: [],
  };
}

function makeOrders(): TableStructure {
  return {
    schema: "public",
    name: "orders",
    kind: "table",
    comment: null,
    columns: [
      {
        name: "id",
        dataType: "bigint",
        nullable: false,
        defaultValue: null,
        isPrimaryKey: true,
        isAutoIncrement: true,
        comment: null,
        ordinalPosition: 1,
      },
      {
        name: "user_id",
        dataType: "bigint",
        nullable: false,
        defaultValue: null,
        isPrimaryKey: false,
        isAutoIncrement: false,
        comment: "Owner of the order",
        ordinalPosition: 2,
      },
      {
        name: "created_at",
        dataType: "timestamp with time zone",
        nullable: false,
        defaultValue: "now()",
        isPrimaryKey: false,
        isAutoIncrement: false,
        comment: null,
        ordinalPosition: 3,
      },
    ],
    primaryKey: { name: "orders_pkey", columns: ["id"] },
    foreignKeys: [
      {
        name: "fk_orders_user",
        columns: ["user_id"],
        refSchema: "public",
        refTable: "users",
        refColumns: ["id"],
        onUpdate: null,
        onDelete: "RESTRICT",
      },
    ],
    indexes: [],
    uniqueConstraints: [],
    triggers: [],
  };
}

function makeUserRoles(): TableStructure {
  return {
    schema: "public",
    name: "user_roles",
    kind: "table",
    comment: null,
    columns: [
      {
        name: "user_id",
        dataType: "bigint",
        nullable: false,
        defaultValue: null,
        isPrimaryKey: true,
        isAutoIncrement: false,
        comment: null,
        ordinalPosition: 1,
      },
      {
        name: "role_id",
        dataType: "bigint",
        nullable: false,
        defaultValue: null,
        isPrimaryKey: true,
        isAutoIncrement: false,
        comment: null,
        ordinalPosition: 2,
      },
    ],
    primaryKey: { name: "user_roles_pkey", columns: ["user_id", "role_id"] },
    foreignKeys: [
      {
        name: "fk_ur_user",
        columns: ["user_id"],
        refSchema: "public",
        refTable: "users",
        refColumns: ["id"],
        onUpdate: null,
        onDelete: "CASCADE",
      },
    ],
    indexes: [],
    uniqueConstraints: [],
    triggers: [],
  };
}

describe("buildDiagramModel", () => {
  it("maps keys, unique indexes, comments, and ignores partial unique indexes", () => {
    const model = buildDiagramModel([makeUsers()]);
    expect(model.tables).toHaveLength(1);
    const users = model.tables[0];
    expect(users.id).toBe("public.users");
    expect(users.comment).toBe("Application users");

    const idCol = users.columns.find((c) => c.name === "id")!;
    expect(idCol.primaryKey).toBe(true);
    expect(idCol.autoIncrement).toBe(true);
    expect(idCol.comment).toBe("Surrogate user identifier");

    const emailCol = users.columns.find((c) => c.name === "email")!;
    expect(emailCol.unique).toBe(true);

    const partialCol = users.columns.find((c) => c.name === "deleted_email")!;
    expect(partialCol.unique).toBe(false);

    const managerCol = users.columns.find((c) => c.name === "manager_id")!;
    expect(managerCol.foreignKey).toBe(true);
    expect(managerCol.fkTargets).toHaveLength(1);
    expect(managerCol.fkTargets[0].refTable).toBe("users");
  });

  it("emits relations only when both tables are present and classifies cardinality accurately", () => {
    // Only `orders` loaded -> FK to missing `users` is not emitted as an edge.
    const single = buildDiagramModel([makeOrders()]);
    expect(single.relations).toHaveLength(0);

    // Load all 4 tables: self-loop (optional 1:N), profile (mandatory 1:1), orders (mandatory 1:N), user_roles (junction 1:N).
    const full = buildDiagramModel([makeUsers(), makeProfiles(), makeOrders(), makeUserRoles()]);
    expect(full.relations).toHaveLength(4);

    const selfRel = full.relations.find((r) => r.name === "fk_users_manager")!;
    expect(selfRel.fromTableId).toBe("public.users");
    expect(selfRel.toTableId).toBe("public.users");
    expect(selfRel.optional).toBe(true);
    expect(selfRel.oneToOne).toBe(false);

    const oneToOne = full.relations.find((r) => r.name === "fk_profiles_user")!;
    expect(oneToOne.oneToOne).toBe(true);
    expect(oneToOne.optional).toBe(false);

    const oneToMany = full.relations.find((r) => r.name === "fk_orders_user")!;
    expect(oneToMany.oneToOne).toBe(false);
    expect(oneToMany.optional).toBe(false);

    // Junction table: FK covers only HALF of the composite PK -> stays many-to-one.
    const junction = full.relations.find((r) => r.name === "fk_ur_user")!;
    expect(junction.oneToOne).toBe(false);
  });

  it("filters visible columns while tracking hiddenColumnCount", () => {
    const keysOnly = buildDiagramModel([makeOrders()], "keys");
    expect(keysOnly.tables[0].visibleColumns.map((c) => c.name)).toEqual(["id", "user_id"]);
    expect(keysOnly.tables[0].hiddenColumnCount).toBe(1);

    const pkOnly = buildDiagramModel([makeOrders()], "primaryKey");
    expect(pkOnly.tables[0].visibleColumns.map((c) => c.name)).toEqual(["id"]);
    expect(pkOnly.tables[0].hiddenColumnCount).toBe(2);
  });
});

describe("layout, geometry, and incremental placement", () => {
  it("places parent tables above child tables and preserves node/edge references on drag", () => {
    const model = buildDiagramModel([makeUsers(), makeOrders()]);
    const pos = autoLayout(model);
    expect(pos["public.users"].y).toBeLessThan(pos["public.orders"].y);

    const nodes1 = buildNodes(model, pos);
    const edges1 = buildEdges(model.relations, nodes1);
    expect(edges1).toHaveLength(2);

    const markers = edgeMarkers(edges1.find((e) => e.relation.name === "fk_orders_user")!);
    expect(markers.from.kind).toBe("many");
    expect(markers.to.kind).toBe("one-one");

    // Drag only `orders`; `users` node and self-loop edge must keep exact object identity.
    const movedPos = { ...pos, "public.orders": { x: 500, y: 300 } };
    const nodes2 = buildNodes(model, movedPos, nodes1);
    expect(nodes2[0]).toBe(nodes1[0]);
    expect(nodes2[1]).not.toBe(nodes1[1]);

    const edges2 = buildEdges(model.relations, nodes2, edges1);
    const selfBefore = edges1.find((e) => e.relation.name === "fk_users_manager");
    const selfAfter = edges2.find((e) => e.relation.name === "fk_users_manager");
    expect(selfAfter).toBe(selfBefore);

    const bounds = getBounds(nodes2);
    expect(bounds.maxX).toBeGreaterThan(bounds.minX);
    expect(bounds.maxY).toBeGreaterThan(bounds.minY);
  });

  it("places newly added tables near related nodes without overlapping", () => {
    const initialModel = buildDiagramModel([makeUsers()]);
    const existingNodes = buildNodes(initialModel, { "public.users": { x: 100, y: 100 } });

    const expanded = buildDiagramModel([makeUsers(), makeOrders(), makeProfiles()]);
    const addedTables = expanded.tables.filter((t) => t.id !== "public.users");
    const placed = placeNewTables(existingNodes, addedTables, expanded.relations);

    const allNodes = buildNodes(expanded, { "public.users": { x: 100, y: 100 }, ...placed });
    for (let i = 0; i < allNodes.length; i++) {
      for (let j = i + 1; j < allNodes.length; j++) {
        const a = allNodes[i];
        const b = allNodes[j];
        const overlaps =
          a.x < b.x + b.width &&
          a.x + a.width > b.x &&
          a.y < b.y + b.height &&
          a.y + a.height > b.y;
        expect(overlaps).toBe(false);
      }
    }
  });
});

describe("Mermaid & DBML export", () => {
  it("generates valid Mermaid erDiagram and DBML output", () => {
    const model = buildDiagramModel([makeUsers(), makeOrders(), makeProfiles()]);

    const mermaid = toMermaid(model);
    expect(mermaid).toContain("erDiagram");
    expect(mermaid).toContain("`timestamp with time zone` created_at");
    expect(mermaid).toContain('public.users ||--o{ public.orders : "fk_orders_user"');
    expect(mermaid).toContain('public.users ||--o| public.profiles : "fk_profiles_user"');
    expect(mermaid).toContain('public.users |o--o{ public.users : "fk_users_manager"');

    const dbml = toDbml(model);
    expect(dbml).toContain("Table public.users {");
    expect(dbml).toContain(`"timestamp with time zone"`);
    expect(dbml).toContain("Note: 'Application users'");
    expect(dbml).toContain("Ref: orders.user_id > users.id");
    expect(dbml).toContain("Ref: profiles.user_id - users.id");
  });
});
