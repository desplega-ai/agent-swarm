import { BaseRbacRepository, sql } from "@desplega/storage";

export class PostgresRbacRepository extends BaseRbacRepository {
  async purgeAuditOlderThanDays(days: number): Promise<number> {
    const result = await this.db.run(sql`
      DELETE FROM permission_audit
       WHERE ts < statement_timestamp() - CAST(${days} AS double precision) * interval '1 day'`);
    return result.changes;
  }

  async ensureDefaultRoleTrigger(): Promise<void> {
    await this.db.run(sql`
      CREATE OR REPLACE FUNCTION trg_users_default_role() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO principal_roles ("principalType", "principalId", "roleId")
        SELECT 'user', NEW.id, 'rbac-role-requester'
        WHERE EXISTS (SELECT 1 FROM roles WHERE id = 'rbac-role-requester')
        ON CONFLICT DO NOTHING;
        RETURN NULL;
      END $$`);
    await this.db.run(sql`
      CREATE OR REPLACE TRIGGER trg_users_default_role AFTER INSERT ON users
      FOR EACH ROW EXECUTE FUNCTION trg_users_default_role()`);
  }
}
