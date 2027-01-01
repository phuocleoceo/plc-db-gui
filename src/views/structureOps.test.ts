import { describe, expect, it } from "vitest";
import type { ColumnDef, TableAlterOp } from "../lib/bindings";
import {
  describeAlterOp,
  engineSupportsComments,
  getEffectiveColumnComment,
  getEffectiveTableComment,
  normalizeComment,
  queueColumnCommentOp,
  queueTableCommentOp,
} from "./structureOps";

function makeCol(name: string, comment: string | null = null): ColumnDef {
  return {
    name,
    dataType: "VARCHAR(255)",
    nullable: true,
    defaultValue: null,
    isPrimaryKey: false,
    isAutoIncrement: false,
    comment,
    ordinalPosition: 1,
  };
}

describe("structureOps comment helpers", () => {
  it("identifies engines supporting native comment DDL", () => {
    expect(engineSupportsComments("postgres")).toBe(true);
    expect(engineSupportsComments("oracle")).toBe(true);
    expect(engineSupportsComments("mySql")).toBe(true);
    expect(engineSupportsComments("mssql")).toBe(true);
    expect(engineSupportsComments("duckDb")).toBe(true);
    expect(engineSupportsComments("clickHouse")).toBe(true);
    expect(engineSupportsComments("sqlite")).toBe(false);
    expect(engineSupportsComments("redis")).toBe(false);
    expect(engineSupportsComments("mongoDb")).toBe(false);
    expect(engineSupportsComments(undefined)).toBe(false);
  });

  it("normalizes whitespace and empty comments to null", () => {
    expect(normalizeComment("  User email  ")).toBe("User email");
    expect(normalizeComment("   ")).toBeNull();
    expect(normalizeComment("")).toBeNull();
    expect(normalizeComment(null)).toBeNull();
  });

  it("queues, replaces, and reverts column comment ops while keeping other ops", () => {
    const email = makeCol("email", "Login email");
    const dropOp: TableAlterOp = { op: "dropColumn", name: "legacy" };

    // Updating comment queues setColumnComment with full column metadata
    const ops1 = queueColumnCommentOp([dropOp], email, "Primary contact email");
    expect(ops1).toHaveLength(2);
    expect(ops1[1]).toEqual({
      op: "setColumnComment",
      name: "email",
      comment: "Primary contact email",
      column: email,
    });
    expect(getEffectiveColumnComment(email, ops1)).toEqual({
      comment: "Primary contact email",
      isPending: true,
    });

    // Updating again replaces the previous setColumnComment instead of duplicating
    const ops2 = queueColumnCommentOp(ops1, email, "");
    expect(ops2).toHaveLength(2);
    expect(ops2[1]).toMatchObject({
      op: "setColumnComment",
      name: "email",
      comment: null,
    });
    expect(getEffectiveColumnComment(email, ops2)).toEqual({
      comment: null,
      isPending: true,
    });

    // Reverting back to the original comment removes the pending op
    const ops3 = queueColumnCommentOp(ops2, email, "  Login email  ");
    expect(ops3).toEqual([dropOp]);
    expect(getEffectiveColumnComment(email, ops3)).toEqual({
      comment: "Login email",
      isPending: false,
    });
  });

  it("queues, replaces, and reverts table comment ops", () => {
    const ops1 = queueTableCommentOp([], "Old note", "New note");
    expect(ops1).toEqual([{ op: "setTableComment", comment: "New note" }]);
    expect(getEffectiveTableComment("Old note", ops1)).toEqual({
      comment: "New note",
      isPending: true,
    });

    const ops2 = queueTableCommentOp(ops1, "Old note", "Old note");
    expect(ops2).toEqual([]);
    expect(getEffectiveTableComment("Old note", ops2)).toEqual({
      comment: "Old note",
      isPending: false,
    });
  });

  it("describes comment ops clearly", () => {
    expect(
      describeAlterOp({ op: "setColumnComment", name: "email", comment: "abc" }),
    ).toBe('Set comment on "email"');
    expect(
      describeAlterOp({ op: "setColumnComment", name: "email", comment: null }),
    ).toBe('Clear comment on "email"');
    expect(describeAlterOp({ op: "setTableComment", comment: "Users" })).toBe(
      "Set table comment",
    );
    expect(describeAlterOp({ op: "setTableComment", comment: null })).toBe(
      "Clear table comment",
    );
    expect(
      describeAlterOp({ op: "setPrimaryKey", name: "users_pkey", columns: ["id", "tenant_id"] }),
    ).toBe("Set Primary Key (id, tenant_id)");
    expect(describeAlterOp({ op: "dropPrimaryKey", name: "users_pkey" })).toBe(
      'Drop Primary Key "users_pkey"',
    );
    expect(
      describeAlterOp({
        op: "addUniqueConstraint",
        constraint: { name: "uq_email", columns: ["email"] },
      }),
    ).toBe('Add Unique "uq_email" (email)');
    expect(describeAlterOp({ op: "dropUniqueConstraint", name: "uq_email" })).toBe(
      'Drop Unique "uq_email"',
    );
  });
});
