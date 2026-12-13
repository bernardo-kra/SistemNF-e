import type { Pool } from "pg";
import { getMigrations } from "better-auth/db/migration";
import { authSchemaOptions } from "./auth.js";

async function migrate(pool: Pool, scope: "control" | "tenant", sql: string, version = `${scope}_001`) {
  // Introspection must not borrow a second connection while another migration waits for our lock.
  // The version is rechecked under the lock, so concurrently compiled DDL is executed only once.
  let generated = "";
  if (scope === "control" && version === "control_001") {
    const migration = await getMigrations(authSchemaOptions(pool));
    generated = await migration.compileMigrations();
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [scope === "control" ? 731241 : 731242]);
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())");
    const existing = await client.query("SELECT version FROM schema_migrations WHERE version=$1", [version]);
    if (!existing.rowCount) {
      // Execute the installed library's compiled schema with the same transaction as our version marker.
      if (generated && generated.trim() !== ";") await client.query(generated);
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
    }
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the original migration error. */ }
    throw error;
  } finally { client.release(); }
}

export async function migrateControl(pool: Pool): Promise<void> {
  await migrate(pool, "control", `
    CREATE TABLE tenants (
      id uuid PRIMARY KEY, name text NOT NULL, database_key text NOT NULL UNIQUE,
      active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE memberships (
      user_id text NOT NULL REFERENCES "user"(id), tenant_id uuid NOT NULL REFERENCES tenants(id),
      role text NOT NULL CHECK (role IN ('owner','operator','viewer')), active boolean NOT NULL DEFAULT true,
      PRIMARY KEY (user_id,tenant_id)
    );
    CREATE INDEX memberships_tenant_idx ON memberships (tenant_id,active);
  `);
  await migrate(pool, "control", `
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "provisioningKey" text;
    CREATE UNIQUE INDEX user_provisioning_key_idx ON "user" ("provisioningKey") WHERE "provisioningKey" IS NOT NULL;
    ALTER TABLE memberships ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK(version > 0);
    ALTER TABLE memberships ADD COLUMN permission_overrides jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(permission_overrides)='object');
    ALTER TABLE memberships ADD COLUMN created_at timestamptz;
    ALTER TABLE memberships ADD COLUMN updated_at timestamptz;
    CREATE TABLE access_audit_events (
      id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id),
      actor_id text NOT NULL REFERENCES "user"(id), target_user_id text NOT NULL REFERENCES "user"(id),
      action text NOT NULL, entity_version integer NOT NULL CHECK(entity_version > 0),
      field_names text[] NOT NULL DEFAULT '{}', at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE(tenant_id,target_user_id,entity_version)
    );
    CREATE INDEX access_audit_tenant_idx ON access_audit_events(tenant_id,at DESC,id DESC);
    CREATE FUNCTION prevent_access_audit_changes() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN RAISE EXCEPTION 'access audit events are append-only' USING ERRCODE='42501'; END; $body$;
    CREATE TRIGGER access_audit_append_only BEFORE UPDATE OR DELETE ON access_audit_events FOR EACH ROW EXECUTE FUNCTION prevent_access_audit_changes();
    CREATE TABLE account_provisioning (
      request_id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), actor_id text NOT NULL REFERENCES "user"(id),
      fingerprint text NOT NULL, provisioning_key uuid NOT NULL UNIQUE,
      user_id text REFERENCES "user"(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
  `, "control_002");
  await migrate(pool, "control", `
    CREATE TABLE platform_administrator (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), user_id text NOT NULL UNIQUE REFERENCES "user"(id),
      active boolean NOT NULL DEFAULT true, version integer NOT NULL DEFAULT 1 CHECK(version>0), configured_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE platform_administrator_events (
      id uuid PRIMARY KEY,user_id text NOT NULL REFERENCES "user"(id),active boolean NOT NULL,version integer NOT NULL,
      source text NOT NULL CHECK(source='administrative-cli'),at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(user_id,version)
    );
    CREATE TRIGGER platform_admin_events_immutable BEFORE UPDATE OR DELETE ON platform_administrator_events FOR EACH ROW EXECUTE FUNCTION prevent_access_audit_changes();
    CREATE TABLE company_onboarding (
      request_id uuid PRIMARY KEY,tenant_id uuid NOT NULL UNIQUE REFERENCES tenants(id),actor_id text NOT NULL REFERENCES "user"(id),
      slot_id uuid NOT NULL UNIQUE,fingerprint text NOT NULL,owner_name text NOT NULL,owner_email text NOT NULL UNIQUE,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),completed_at timestamptz
    );
    CREATE TABLE company_admission_events (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL UNIQUE REFERENCES tenants(id),actor_id text NOT NULL REFERENCES "user"(id),
      at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TRIGGER company_events_immutable BEFORE UPDATE OR DELETE ON company_admission_events FOR EACH ROW EXECUTE FUNCTION prevent_access_audit_changes();
  `, "control_003");
}

export async function migrateTenant(pool: Pool): Promise<void> {
  await migrate(pool, "tenant", `
    CREATE TABLE customers (
      id uuid PRIMARY KEY, name text NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
      email text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '',
      type text NOT NULL CHECK(type IN ('Pessoa física','Empresa')), active boolean NOT NULL DEFAULT true,
      version integer NOT NULL DEFAULT 1 CHECK(version > 0),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX customers_name_idx ON customers (lower(name),id);
    CREATE TABLE audit_events (
      id uuid PRIMARY KEY, tenant_id uuid NOT NULL, actor_id text NOT NULL,
      action text NOT NULL, entity_type text NOT NULL, entity_id uuid NOT NULL,
      entity_version integer NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp(),
      field_names text[] NOT NULL DEFAULT '{}', UNIQUE(entity_type,entity_id,entity_version)
    );
    CREATE INDEX audit_events_entity_idx ON audit_events(entity_type,entity_id,at DESC);
    CREATE FUNCTION prevent_audit_changes() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN RAISE EXCEPTION 'audit events are append-only' USING ERRCODE='42501'; END; $body$;
    CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `);
  await migrate(pool, "tenant", `
    ALTER TABLE audit_events ADD COLUMN before_values jsonb NOT NULL DEFAULT '{}';
    ALTER TABLE audit_events ADD COLUMN after_values jsonb NOT NULL DEFAULT '{}';
    CREATE TABLE operational_records (
      entity_type text NOT NULL CHECK(entity_type IN ('product','sale','order','purchase','technician','link')),
      id uuid NOT NULL, body jsonb NOT NULL CHECK(jsonb_typeof(body)='object'), version integer NOT NULL CHECK(version>0),
      created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, created_by text NOT NULL, updated_by text NOT NULL,
      PRIMARY KEY(entity_type,id)
    );
    CREATE TABLE stock_balances (
      product_id uuid PRIMARY KEY, physical bigint NOT NULL DEFAULT 0 CHECK(physical>=0 AND physical<=1000000000),
      reserved bigint NOT NULL DEFAULT 0 CHECK(reserved>=0 AND reserved<=physical), version integer NOT NULL DEFAULT 0 CHECK(version>=0), updated_at timestamptz,updated_by text
    );
    CREATE TABLE operational_requests (id uuid PRIMARY KEY,command text NOT NULL,fingerprint text NOT NULL,entity_type text NOT NULL,entity_id uuid NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp());
    CREATE TABLE stock_movements (id uuid PRIMARY KEY,request_id uuid NOT NULL,product_id uuid NOT NULL,physical_delta bigint NOT NULL,reserved_delta bigint NOT NULL,reference text NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(request_id,product_id));
    CREATE TRIGGER movements_append_only BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TABLE operational_coordination (id integer PRIMARY KEY CHECK(id=1),sale_number integer NOT NULL DEFAULT 0,order_number integer NOT NULL DEFAULT 0);
    INSERT INTO operational_coordination(id) VALUES(1);
    CREATE TABLE customer_requests(request_id uuid PRIMARY KEY,fingerprint text NOT NULL,customer_id uuid NOT NULL REFERENCES customers(id));
  `, "tenant_002");
  await migrate(pool, "tenant", `
    CREATE TABLE finance_accounts (
      id uuid PRIMARY KEY,name text NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
      type text NOT NULL CHECK(type IN ('cash','bank')),active boolean NOT NULL DEFAULT true,
      version integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL,created_by text NOT NULL
    );
    CREATE TABLE finance_shifts (
      id uuid PRIMARY KEY,account_id uuid NOT NULL REFERENCES finance_accounts(id),
      status text NOT NULL CHECK(status IN ('open','closed')),opening_balance_cents bigint NOT NULL CHECK(opening_balance_cents>=0),
      opened_at timestamptz NOT NULL,opened_by text NOT NULL,closed_at timestamptz,closed_by text,
      counted_cents bigint CHECK(counted_cents>=0),expected_cents bigint,difference_cents bigint,version integer NOT NULL DEFAULT 1
    );
    CREATE UNIQUE INDEX finance_one_open_shift ON finance_shifts(account_id) WHERE status='open';
    CREATE TABLE finance_agreements (
      id uuid PRIMARY KEY,source_type text NOT NULL CHECK(source_type IN ('sale','order')),source_id uuid NOT NULL,
      source_label text NOT NULL,customer_id uuid NOT NULL REFERENCES customers(id),customer_name text NOT NULL,
      principal_cents bigint NOT NULL CHECK(principal_cents>0),created_at timestamptz NOT NULL,created_by text NOT NULL,
      UNIQUE(source_type,source_id)
    );
    CREATE INDEX finance_agreement_customer ON finance_agreements(customer_id,id);
    CREATE TABLE finance_installments (
      id uuid PRIMARY KEY,agreement_id uuid NOT NULL REFERENCES finance_agreements(id),
      kind text NOT NULL CHECK(kind IN ('down_payment','installment')),number integer NOT NULL,count integer NOT NULL,
      amount_cents bigint NOT NULL CHECK(amount_cents>0),due date NOT NULL,created_at timestamptz NOT NULL,
      UNIQUE(agreement_id,kind,number)
    );
    CREATE INDEX finance_installment_due ON finance_installments(due,created_at,id);
    CREATE TABLE finance_payments (
      id uuid PRIMARY KEY,customer_id uuid NOT NULL REFERENCES customers(id),account_id uuid NOT NULL REFERENCES finance_accounts(id),
      shift_id uuid REFERENCES finance_shifts(id),amount_cents bigint NOT NULL CHECK(amount_cents>0),
      method text NOT NULL CHECK(method IN ('cash','pix','transfer')),reference text NOT NULL,
      at timestamptz NOT NULL,actor_id text NOT NULL,receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object')
    );
    CREATE INDEX finance_payment_customer ON finance_payments(customer_id,at DESC,id DESC);
    CREATE TABLE finance_allocations (
      payment_id uuid NOT NULL REFERENCES finance_payments(id),installment_id uuid NOT NULL REFERENCES finance_installments(id),
      amount_cents bigint NOT NULL CHECK(amount_cents>0),PRIMARY KEY(payment_id,installment_id)
    );
    CREATE INDEX finance_allocation_installment ON finance_allocations(installment_id,payment_id);
    CREATE TABLE finance_movements (
      id uuid PRIMARY KEY,account_id uuid NOT NULL REFERENCES finance_accounts(id),payment_id uuid NOT NULL UNIQUE REFERENCES finance_payments(id),
      shift_id uuid REFERENCES finance_shifts(id),amount_cents bigint NOT NULL CHECK(amount_cents>0),at timestamptz NOT NULL
    );
    CREATE INDEX finance_movement_account ON finance_movements(account_id,at,id);
    CREATE TRIGGER finance_agreements_immutable BEFORE UPDATE OR DELETE ON finance_agreements FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_installments_immutable BEFORE UPDATE OR DELETE ON finance_installments FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_payments_immutable BEFORE UPDATE OR DELETE ON finance_payments FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_allocations_immutable BEFORE UPDATE OR DELETE ON finance_allocations FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_movements_immutable BEFORE UPDATE OR DELETE ON finance_movements FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_003");
  await migrate(pool, "tenant", `
    CREATE TABLE tenant_admission (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),slot_id uuid NOT NULL UNIQUE,tenant_id uuid UNIQUE,
      prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),claimed_at timestamptz,
      CHECK((tenant_id IS NULL AND claimed_at IS NULL) OR (tenant_id IS NOT NULL AND claimed_at IS NOT NULL))
    );
    CREATE FUNCTION protect_tenant_admission() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF TG_OP='DELETE' OR NEW.slot_id<>OLD.slot_id OR NEW.prepared_at<>OLD.prepared_at OR
        (OLD.tenant_id IS NOT NULL AND (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.claimed_at IS DISTINCT FROM OLD.claimed_at)) THEN
        RAISE EXCEPTION 'admission binding is permanent' USING ERRCODE='42501';
      END IF;
      RETURN NEW;
    END; $body$;
    CREATE TRIGGER tenant_admission_monotonic BEFORE UPDATE OR DELETE ON tenant_admission FOR EACH ROW EXECUTE FUNCTION protect_tenant_admission();
  `, "tenant_004");
  await migrate(pool, "tenant", `
    CREATE TABLE company_branding (
      singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),version integer NOT NULL CHECK(version>0),
      logo bytea,logo_width integer,logo_height integer,background bytea,background_width integer,background_height integer,
      background_opacity integer NOT NULL DEFAULT 10 CHECK(background_opacity BETWEEN 0 AND 20),updated_at timestamptz NOT NULL,updated_by text NOT NULL,
      CHECK((logo IS NULL AND logo_width IS NULL AND logo_height IS NULL) OR (logo IS NOT NULL AND logo_width IS NOT NULL AND logo_height IS NOT NULL AND octet_length(logo) BETWEEN 1 AND 524288 AND logo_width BETWEEN 1 AND 600 AND logo_height BETWEEN 1 AND 300)),
      CHECK((background IS NULL AND background_width IS NULL AND background_height IS NULL) OR (background IS NOT NULL AND background_width IS NOT NULL AND background_height IS NOT NULL AND octet_length(background) BETWEEN 1 AND 524288 AND background_width BETWEEN 1 AND 1200 AND background_height BETWEEN 1 AND 1600))
    );
    CREATE TABLE company_branding_requests (
      id uuid PRIMARY KEY,actor_id text NOT NULL,fingerprint text NOT NULL,version integer NOT NULL CHECK(version>=0),at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TRIGGER company_branding_requests_immutable BEFORE UPDATE OR DELETE ON company_branding_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_005");
  await migrate(pool, "tenant", `
    CREATE TABLE nfeio_sandbox_requests (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,actor_id text NOT NULL,
      kind text NOT NULL CHECK(kind IN ('company','municipal','invoice')),
      company_id text,payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),fingerprint text NOT NULL,
      environment text NOT NULL DEFAULT 'Development' CHECK(environment='Development'),
      at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(tenant_id,kind),
      CHECK((kind='company' AND company_id IS NULL) OR (kind<>'company' AND company_id IS NOT NULL))
    );
    CREATE TABLE nfeio_sandbox_events (
      sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,request_id uuid NOT NULL REFERENCES nfeio_sandbox_requests(id),
      state text NOT NULL CHECK(state IN ('known','unknown','rejected','observed')),
      response jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(response)='object'),code text NOT NULL DEFAULT '',
      at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX nfeio_sandbox_events_request ON nfeio_sandbox_events(request_id,sequence DESC);
    CREATE TRIGGER nfeio_sandbox_requests_immutable BEFORE UPDATE OR DELETE ON nfeio_sandbox_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER nfeio_sandbox_events_immutable BEFORE UPDATE OR DELETE ON nfeio_sandbox_events FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_006");
  await migrate(pool, "tenant", `
    CREATE TABLE nfse_dps_counters (
      environment text NOT NULL CHECK(environment='production-restricted'),
      municipality_code text NOT NULL CHECK(municipality_code ~ '^[0-9]{7}$'),
      issuer_cnpj text NOT NULL CHECK(issuer_cnpj ~ '^[A-Z0-9]{12}[0-9]{2}$'),
      series integer NOT NULL CHECK(series BETWEEN 1 AND 49999),
      last_number bigint NOT NULL CHECK(last_number BETWEEN 0 AND 999999999999999),
      PRIMARY KEY(environment,municipality_code,issuer_cnpj,series)
    );
    CREATE FUNCTION protect_nfse_dps_counter() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF TG_OP='DELETE' THEN RAISE EXCEPTION 'DPS counter is permanent' USING ERRCODE='42501'; END IF;
      IF NEW.environment<>OLD.environment OR NEW.municipality_code<>OLD.municipality_code OR NEW.issuer_cnpj<>OLD.issuer_cnpj OR NEW.series<>OLD.series OR NEW.last_number<>OLD.last_number+1 THEN
        RAISE EXCEPTION 'DPS counter must advance by one' USING ERRCODE='42501';
      END IF;
      RETURN NEW;
    END; $body$;
    CREATE TRIGGER nfse_dps_counter_monotonic BEFORE UPDATE OR DELETE ON nfse_dps_counters FOR EACH ROW EXECUTE FUNCTION protect_nfse_dps_counter();
    CREATE TABLE nfse_dps_drafts (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,environment text NOT NULL CHECK(environment='production-restricted'),
      order_id uuid NOT NULL,order_version integer NOT NULL CHECK(order_version>0),source_type text NOT NULL DEFAULT 'order' CHECK(source_type='order'),
      customer_id uuid NOT NULL REFERENCES customers(id),actor_id text NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),
      municipality_code text NOT NULL,issuer_cnpj text NOT NULL,series integer NOT NULL,number bigint NOT NULL CHECK(number BETWEEN 1 AND 999999999999999),
      dps_id text NOT NULL UNIQUE CHECK(length(dps_id)=45),schema_id text NOT NULL,
      fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),xml text NOT NULL CHECK(octet_length(xml) BETWEEN 1 AND 131072),
      service_amount_cents bigint NOT NULL CHECK(service_amount_cents BETWEEN 1 AND 1000000000000),
      excluded_parts_cents bigint CHECK(excluded_parts_cents BETWEEN 0 AND 1000000000000),pending_checks text[] NOT NULL CHECK(cardinality(pending_checks)>0),
      UNIQUE(tenant_id,environment,order_id),UNIQUE(environment,municipality_code,issuer_cnpj,series,number),
      FOREIGN KEY(source_type,order_id) REFERENCES operational_records(entity_type,id),
      FOREIGN KEY(environment,municipality_code,issuer_cnpj,series) REFERENCES nfse_dps_counters(environment,municipality_code,issuer_cnpj,series)
    );
    CREATE TABLE nfse_dps_requests (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,actor_id text NOT NULL,fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
      draft_id uuid NOT NULL REFERENCES nfse_dps_drafts(id),at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE nfse_dps_events (
      sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,draft_id uuid NOT NULL REFERENCES nfse_dps_drafts(id),
      kind text NOT NULL CHECK(kind='prepared'),actor_id text NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(draft_id,kind)
    );
    CREATE TRIGGER nfse_dps_drafts_immutable BEFORE UPDATE OR DELETE ON nfse_dps_drafts FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER nfse_dps_requests_immutable BEFORE UPDATE OR DELETE ON nfse_dps_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER nfse_dps_events_immutable BEFORE UPDATE OR DELETE ON nfse_dps_events FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_007");
  await migrate(pool, "tenant", `
    CREATE TABLE fiscal_records (
      kind text NOT NULL CHECK(kind IN ('profile','customer')),entity_id uuid NOT NULL,tenant_id uuid NOT NULL,
      version integer NOT NULL CHECK(version>0),body jsonb NOT NULL CHECK(jsonb_typeof(body)='object'),
      actor_id text NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(kind,entity_id)
    );
    CREATE TABLE fiscal_record_versions (
      kind text NOT NULL,entity_id uuid NOT NULL,tenant_id uuid NOT NULL,version integer NOT NULL CHECK(version>0),
      body jsonb NOT NULL CHECK(jsonb_typeof(body)='object'),field_names text[] NOT NULL,actor_id text NOT NULL,at timestamptz NOT NULL,
      PRIMARY KEY(kind,entity_id,version),FOREIGN KEY(kind,entity_id) REFERENCES fiscal_records(kind,entity_id)
    );
    CREATE TABLE fiscal_settings_requests (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,actor_id text NOT NULL,fingerprint text NOT NULL,
      result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE fiscal_prepare_requests (
      id uuid PRIMARY KEY REFERENCES nfse_dps_requests(id),tenant_id uuid NOT NULL,actor_id text NOT NULL,fingerprint text NOT NULL,
      draft_id uuid NOT NULL REFERENCES nfse_dps_drafts(id),profile_version integer NOT NULL CHECK(profile_version>0),
      customer_fiscal_version integer NOT NULL CHECK(customer_fiscal_version>0),at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TRIGGER fiscal_record_versions_immutable BEFORE UPDATE OR DELETE ON fiscal_record_versions FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER fiscal_settings_requests_immutable BEFORE UPDATE OR DELETE ON fiscal_settings_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER fiscal_prepare_requests_immutable BEFORE UPDATE OR DELETE ON fiscal_prepare_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_008");
  await migrate(pool, "tenant", `
    CREATE TABLE nfse_a1_custody (
      tenant_id uuid PRIMARY KEY,version integer NOT NULL CHECK(version>0),
      issuer_cnpj text NOT NULL CHECK(issuer_cnpj ~ '^[A-Z0-9]{12}[0-9]{2}$'),
      fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
      valid_from timestamptz NOT NULL CHECK(isfinite(valid_from)),valid_to timestamptz NOT NULL CHECK(isfinite(valid_to) AND valid_to>valid_from),
      key_bits integer NOT NULL CHECK(key_bits BETWEEN 2048 AND 8192),
      key_id text NOT NULL CHECK(key_id ~ '^[a-z][a-z0-9_-]{0,31}$'),
      nonce bytea NOT NULL CHECK(octet_length(nonce)=12),tag bytea NOT NULL CHECK(octet_length(tag)=16),
      ciphertext bytea NOT NULL CHECK(octet_length(ciphertext) BETWEEN 9 AND 1050632),
      updated_by text NOT NULL CHECK(length(updated_by) BETWEEN 1 AND 200),updated_at timestamptz NOT NULL CHECK(isfinite(updated_at))
    );
    CREATE TABLE nfse_a1_requests (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,actor_id text NOT NULL,
      key_id text NOT NULL CHECK(key_id ~ '^[a-z][a-z0-9_-]{0,31}$'),mac text NOT NULL CHECK(mac ~ '^[a-f0-9]{64}$'),
      result jsonb NOT NULL CHECK(jsonb_typeof(result)='object' AND octet_length(result::text)<=8192),
      at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TRIGGER nfse_a1_requests_immutable BEFORE UPDATE OR DELETE ON nfse_a1_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER nfse_a1_custody_permanent BEFORE DELETE ON nfse_a1_custody FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_009");
  await migrate(pool, "tenant", `
    ALTER TABLE nfse_dps_drafts ADD CONSTRAINT nfse_dps_drafts_tenant_id UNIQUE(tenant_id,id);
    CREATE TABLE nfse_dps_signatures (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,draft_id uuid NOT NULL UNIQUE,
      certificate_version integer NOT NULL CHECK(certificate_version>0),
      certificate_fingerprint text NOT NULL CHECK(certificate_fingerprint ~ '^[a-f0-9]{64}$'),
      profile text NOT NULL CHECK(profile='experimental-rsa-sha256-c14n-v1'),
      xml text NOT NULL CHECK(octet_length(xml) BETWEEN 1 AND 163840),
      xml_sha256 text NOT NULL CHECK(xml_sha256 ~ '^[a-f0-9]{64}$'),
      source_xml_sha256 text NOT NULL CHECK(source_xml_sha256 ~ '^[a-f0-9]{64}$'),
      pending_checks text[] NOT NULL CHECK(cardinality(pending_checks) BETWEEN 1 AND 20),
      actor_id text NOT NULL CHECK(length(actor_id) BETWEEN 1 AND 200),
      at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(at)),
      UNIQUE(tenant_id,id),FOREIGN KEY(tenant_id,draft_id) REFERENCES nfse_dps_drafts(tenant_id,id)
    );
    CREATE TABLE nfse_dps_signature_requests (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,actor_id text NOT NULL CHECK(length(actor_id) BETWEEN 1 AND 200),
      signature_id uuid NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(at)),
      FOREIGN KEY(tenant_id,signature_id) REFERENCES nfse_dps_signatures(tenant_id,id)
    );
    CREATE TRIGGER nfse_dps_signatures_immutable BEFORE UPDATE OR DELETE ON nfse_dps_signatures FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER nfse_dps_signature_requests_immutable BEFORE UPDATE OR DELETE ON nfse_dps_signature_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_010");
  await migrate(pool, "tenant", `
    CREATE TABLE fiscal_simulations (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,reference text NOT NULL UNIQUE CHECK(reference LIKE 'SIM-%'),
      environment text NOT NULL DEFAULT 'simulation' CHECK(environment='simulation'),
      provider text NOT NULL DEFAULT 'local_simulator' CHECK(provider='local_simulator'),
      model text NOT NULL DEFAULT 'NFS-e' CHECK(model='NFS-e'),
      source_type text NOT NULL DEFAULT 'order' CHECK(source_type='order'),source_id uuid NOT NULL,
      source_version integer NOT NULL CHECK(source_version>0),snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot)='object' AND octet_length(snapshot::text)<=8192),
      scenario text NOT NULL CHECK(scenario IN ('accepted','rejected','unknown_after_accept')),
      state text NOT NULL CHECK(state IN ('simulated_accepted','simulated_rejected','simulated_unknown')),
      version integer NOT NULL CHECK(version BETWEEN 1 AND 2),created_by text NOT NULL,updated_by text NOT NULL,
      created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL,
      UNIQUE(tenant_id,id),UNIQUE(tenant_id,source_id,source_version,scenario),
      FOREIGN KEY(source_type,source_id) REFERENCES operational_records(entity_type,id)
    );
    CREATE TABLE fiscal_simulation_requests (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,actor_id text NOT NULL,
      command text NOT NULL CHECK(command IN ('start','reconcile')),fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
      simulation_id uuid NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),
      FOREIGN KEY(tenant_id,simulation_id) REFERENCES fiscal_simulations(tenant_id,id)
    );
    CREATE TABLE fiscal_simulation_events (
      tenant_id uuid NOT NULL,simulation_id uuid NOT NULL,version integer NOT NULL CHECK(version BETWEEN 1 AND 2),
      kind text NOT NULL CHECK(kind IN ('created','reconciled')),actor_id text NOT NULL,actor_name text NOT NULL,at timestamptz NOT NULL,
      PRIMARY KEY(simulation_id,version),FOREIGN KEY(tenant_id,simulation_id) REFERENCES fiscal_simulations(tenant_id,id)
    );
    CREATE TRIGGER fiscal_simulations_permanent BEFORE DELETE ON fiscal_simulations FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER fiscal_simulation_requests_immutable BEFORE UPDATE OR DELETE ON fiscal_simulation_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER fiscal_simulation_events_immutable BEFORE UPDATE OR DELETE ON fiscal_simulation_events FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_011");
  await migrate(pool, "tenant", `
    ALTER TABLE nfse_dps_signatures ADD CONSTRAINT nfse_dps_signatures_submission_source UNIQUE(tenant_id,id,draft_id);
    CREATE TABLE nfse_dps_submission_attempts (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,signature_id uuid NOT NULL UNIQUE,draft_id uuid NOT NULL UNIQUE,
      environment text NOT NULL DEFAULT 'production-restricted' CHECK(environment='production-restricted'),
      dps_id text NOT NULL,xml_sha256 text NOT NULL CHECK(xml_sha256 ~ '^[a-f0-9]{64}$'),
      state text NOT NULL CHECK(state IN ('dispatch_reserved','result_unknown','response_unverified')),
      version integer NOT NULL CHECK(version BETWEEN 1 AND 3),
      reason text NOT NULL CHECK(reason IN ('reserved','transport_failure','deadline_elapsed','receipt_received')),
      http_status integer CHECK(http_status BETWEEN 200 AND 599),response_sha256 text CHECK(response_sha256 ~ '^[a-f0-9]{64}$'),
      created_by text NOT NULL,updated_by text NOT NULL,created_at timestamptz NOT NULL CHECK(isfinite(created_at)),
      updated_at timestamptz NOT NULL CHECK(isfinite(updated_at) AND updated_at>=created_at),
      expires_at timestamptz NOT NULL CHECK(isfinite(expires_at) AND expires_at>created_at),
      UNIQUE(tenant_id,id),FOREIGN KEY(tenant_id,signature_id,draft_id) REFERENCES nfse_dps_signatures(tenant_id,id,draft_id),
      CHECK((state='dispatch_reserved' AND version=1 AND reason='reserved' AND http_status IS NULL AND response_sha256 IS NULL)
        OR (state='result_unknown' AND version=2 AND reason IN ('transport_failure','deadline_elapsed') AND http_status IS NULL AND response_sha256 IS NULL)
        OR (state='response_unverified' AND version IN (2,3) AND reason='receipt_received' AND http_status IS NOT NULL AND response_sha256 IS NOT NULL))
    );
    CREATE TABLE nfse_dps_submission_requests (
      id uuid PRIMARY KEY,tenant_id uuid NOT NULL,actor_id text NOT NULL,
      command text NOT NULL CHECK(command IN ('start','outcome','recover')),fingerprint text NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
      attempt_id uuid NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),
      FOREIGN KEY(tenant_id,attempt_id) REFERENCES nfse_dps_submission_attempts(tenant_id,id)
    );
    CREATE TABLE nfse_dps_submission_events (
      tenant_id uuid NOT NULL,attempt_id uuid NOT NULL,version integer NOT NULL CHECK(version BETWEEN 1 AND 3),
      state text NOT NULL CHECK(state IN ('dispatch_reserved','result_unknown','response_unverified')),
      reason text NOT NULL CHECK(reason IN ('reserved','transport_failure','deadline_elapsed','receipt_received')),
      http_status integer CHECK(http_status BETWEEN 200 AND 599),response_sha256 text CHECK(response_sha256 ~ '^[a-f0-9]{64}$'),
      actor_id text NOT NULL,at timestamptz NOT NULL CHECK(isfinite(at)),PRIMARY KEY(attempt_id,version),
      FOREIGN KEY(tenant_id,attempt_id) REFERENCES nfse_dps_submission_attempts(tenant_id,id)
    );
    CREATE TRIGGER nfse_dps_submission_attempts_permanent BEFORE DELETE ON nfse_dps_submission_attempts FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER nfse_dps_submission_requests_immutable BEFORE UPDATE OR DELETE ON nfse_dps_submission_requests FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER nfse_dps_submission_events_immutable BEFORE UPDATE OR DELETE ON nfse_dps_submission_events FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_012");
  await migrate(pool, "tenant", `
    ALTER TABLE finance_payments DROP CONSTRAINT finance_payments_method_check;
    ALTER TABLE finance_payments ADD CONSTRAINT finance_payments_method_check CHECK(method IN ('cash','pix','transfer','card'));
    CREATE TABLE finance_card_sales (
      id uuid PRIMARY KEY,payment_id uuid NOT NULL UNIQUE REFERENCES finance_payments(id),account_id uuid NOT NULL REFERENCES finance_accounts(id),
      card_type text NOT NULL CHECK(card_type IN ('credit','debit')),installment_count integer NOT NULL CHECK(installment_count BETWEEN 1 AND 24),
      amount_cents bigint NOT NULL CHECK(amount_cents>0),gross_cents bigint NOT NULL CHECK(gross_cents>=amount_cents),
      net_cents bigint NOT NULL CHECK(net_cents>0 AND net_cents<=gross_cents),created_at timestamptz NOT NULL,created_by text NOT NULL,
      CHECK(card_type='credit' OR installment_count=1)
    );
    CREATE TABLE finance_card_receivables (
      id uuid PRIMARY KEY,card_sale_id uuid NOT NULL REFERENCES finance_card_sales(id),number integer NOT NULL,count integer NOT NULL,
      gross_cents bigint NOT NULL CHECK(gross_cents>0),net_cents bigint NOT NULL CHECK(net_cents>0 AND net_cents<=gross_cents),due date NOT NULL,
      UNIQUE(card_sale_id,number)
    );
    CREATE INDEX finance_card_receivable_due ON finance_card_receivables(due,card_sale_id,number);
    ALTER TABLE finance_movements ALTER COLUMN payment_id DROP NOT NULL;
    ALTER TABLE finance_movements ADD COLUMN card_receivable_id uuid UNIQUE REFERENCES finance_card_receivables(id);
    ALTER TABLE finance_movements ADD CONSTRAINT finance_movement_origin CHECK((payment_id IS NULL)<>(card_receivable_id IS NULL));
    CREATE TABLE finance_card_settlements (
      receivable_id uuid PRIMARY KEY REFERENCES finance_card_receivables(id),movement_id uuid NOT NULL UNIQUE REFERENCES finance_movements(id),
      settled_at timestamptz NOT NULL,settled_by text NOT NULL
    );
    CREATE TRIGGER finance_card_sales_immutable BEFORE UPDATE OR DELETE ON finance_card_sales FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_card_receivables_immutable BEFORE UPDATE OR DELETE ON finance_card_receivables FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_card_settlements_immutable BEFORE UPDATE OR DELETE ON finance_card_settlements FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_013");
  await migrate(pool, "tenant", `
    CREATE TABLE finance_reversals (
      payment_id uuid PRIMARY KEY REFERENCES finance_payments(id),reason text NOT NULL CHECK(length(reason) BETWEEN 3 AND 300),
      shift_id uuid REFERENCES finance_shifts(id),at timestamptz NOT NULL,actor_id text NOT NULL
    );
    ALTER TABLE finance_movements DROP CONSTRAINT finance_movements_amount_cents_check;
    ALTER TABLE finance_movements DROP CONSTRAINT finance_movement_origin;
    ALTER TABLE finance_movements ADD COLUMN reversal_of uuid UNIQUE REFERENCES finance_reversals(payment_id);
    ALTER TABLE finance_movements ADD CONSTRAINT finance_movement_origin CHECK(num_nonnulls(payment_id,card_receivable_id,reversal_of)=1);
    ALTER TABLE finance_movements ADD CONSTRAINT finance_movement_sign CHECK(amount_cents<>0 AND (amount_cents<0)=(reversal_of IS NOT NULL));
    CREATE VIEW finance_effective_allocations AS SELECT a.* FROM finance_allocations a WHERE NOT EXISTS (SELECT 1 FROM finance_reversals r WHERE r.payment_id=a.payment_id);
    CREATE TRIGGER finance_reversals_immutable BEFORE UPDATE OR DELETE ON finance_reversals FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_014");
  await migrate(pool, "tenant", `
    CREATE TABLE finance_card_fees (
      id uuid PRIMARY KEY,machine text NOT NULL CHECK(length(machine) BETWEEN 1 AND 80),card_type text NOT NULL CHECK(card_type IN ('credit','debit')),
      min_installments integer NOT NULL CHECK(min_installments BETWEEN 1 AND 24),max_installments integer NOT NULL CHECK(max_installments BETWEEN min_installments AND 24),
      active boolean NOT NULL,fee_bps integer CHECK(fee_bps BETWEEN 0 AND 10000),first_due_days integer CHECK(first_due_days BETWEEN 0 AND 120),
      created_at timestamptz NOT NULL,created_by text NOT NULL,
      CHECK(card_type='credit' OR max_installments=1),CHECK(NOT active OR (fee_bps IS NOT NULL AND first_due_days IS NOT NULL))
    );
    CREATE INDEX finance_card_fee_rule ON finance_card_fees(lower(machine),card_type,min_installments,max_installments,created_at DESC);
    CREATE TRIGGER finance_card_fees_immutable BEFORE UPDATE OR DELETE ON finance_card_fees FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_015");
  await migrate(pool, "tenant", `
    CREATE TABLE finance_adjustments (
      id uuid PRIMARY KEY,kind text NOT NULL CHECK(kind IN ('withdrawal','deposit','transfer')),account_id uuid NOT NULL REFERENCES finance_accounts(id),
      target_account_id uuid REFERENCES finance_accounts(id),amount_cents bigint NOT NULL CHECK(amount_cents>0),reason text NOT NULL CHECK(length(reason) BETWEEN 3 AND 300),
      shift_id uuid REFERENCES finance_shifts(id),target_shift_id uuid REFERENCES finance_shifts(id),at timestamptz NOT NULL,actor_id text NOT NULL,
      CHECK((kind='transfer')=(target_account_id IS NOT NULL)),CHECK(target_account_id IS NULL OR target_account_id<>account_id)
    );
    ALTER TABLE finance_movements DROP CONSTRAINT finance_movement_origin;
    ALTER TABLE finance_movements DROP CONSTRAINT finance_movement_sign;
    ALTER TABLE finance_movements ADD COLUMN adjustment_id uuid REFERENCES finance_adjustments(id);
    ALTER TABLE finance_movements ADD CONSTRAINT finance_movement_origin CHECK(num_nonnulls(payment_id,card_receivable_id,reversal_of,adjustment_id)=1);
    ALTER TABLE finance_movements ADD CONSTRAINT finance_movement_sign CHECK(amount_cents<>0 AND (reversal_of IS NULL OR amount_cents<0) AND (adjustment_id IS NOT NULL OR reversal_of IS NOT NULL OR amount_cents>0));
    CREATE UNIQUE INDEX finance_movement_adjustment ON finance_movements(adjustment_id,account_id) WHERE adjustment_id IS NOT NULL;
    CREATE TRIGGER finance_adjustments_immutable BEFORE UPDATE OR DELETE ON finance_adjustments FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_016");
  await migrate(pool, "tenant", `
    CREATE TABLE finance_payables (
      id uuid PRIMARY KEY,payee text NOT NULL CHECK(length(payee) BETWEEN 1 AND 160),
      category text NOT NULL CHECK(category IN ('purchase','rent','payroll','taxes','utilities','services','marketing','fees','other')),
      description text NOT NULL CHECK(length(description)<=300),purchase_id uuid UNIQUE,source_label text,total_cents bigint NOT NULL CHECK(total_cents>0),
      created_at timestamptz NOT NULL,created_by text NOT NULL
    );
    CREATE TABLE finance_payable_installments (
      id uuid PRIMARY KEY,payable_id uuid NOT NULL REFERENCES finance_payables(id),number integer NOT NULL CHECK(number BETWEEN 1 AND count),count integer NOT NULL CHECK(count BETWEEN 1 AND 60),
      amount_cents bigint NOT NULL CHECK(amount_cents>0),due date NOT NULL,created_at timestamptz NOT NULL,UNIQUE(payable_id,number)
    );
    CREATE INDEX finance_payable_installments_due ON finance_payable_installments(due);
    CREATE TABLE finance_payable_payments (
      id uuid PRIMARY KEY,installment_id uuid NOT NULL REFERENCES finance_payable_installments(id),account_id uuid NOT NULL REFERENCES finance_accounts(id),
      shift_id uuid REFERENCES finance_shifts(id),amount_cents bigint NOT NULL CHECK(amount_cents>0),reference text NOT NULL CHECK(length(reference) BETWEEN 1 AND 160),
      at timestamptz NOT NULL,actor_id text NOT NULL
    );
    CREATE INDEX finance_payable_payments_installment ON finance_payable_payments(installment_id);
    ALTER TABLE finance_movements DROP CONSTRAINT finance_movement_origin;
    ALTER TABLE finance_movements DROP CONSTRAINT finance_movement_sign;
    ALTER TABLE finance_movements ADD COLUMN payable_payment_id uuid UNIQUE REFERENCES finance_payable_payments(id);
    ALTER TABLE finance_movements ADD CONSTRAINT finance_movement_origin CHECK(num_nonnulls(payment_id,card_receivable_id,reversal_of,adjustment_id,payable_payment_id)=1);
    ALTER TABLE finance_movements ADD CONSTRAINT finance_movement_sign CHECK(amount_cents<>0 AND (reversal_of IS NULL OR amount_cents<0) AND (payable_payment_id IS NULL OR amount_cents<0)
      AND (adjustment_id IS NOT NULL OR reversal_of IS NOT NULL OR payable_payment_id IS NOT NULL OR amount_cents>0));
    CREATE TRIGGER finance_payables_immutable BEFORE UPDATE OR DELETE ON finance_payables FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_payable_installments_immutable BEFORE UPDATE OR DELETE ON finance_payable_installments FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TRIGGER finance_payable_payments_immutable BEFORE UPDATE OR DELETE ON finance_payable_payments FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_017");
  await migrate(pool, "tenant", `
    CREATE TABLE finance_credit_limits (
      id uuid PRIMARY KEY,customer_id uuid NOT NULL REFERENCES customers(id),limit_cents bigint CHECK(limit_cents>=0),
      created_at timestamptz NOT NULL,created_by text NOT NULL
    );
    CREATE INDEX finance_credit_limits_customer ON finance_credit_limits(customer_id,created_at DESC);
    CREATE TRIGGER finance_credit_limits_immutable BEFORE UPDATE OR DELETE ON finance_credit_limits FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
  `, "tenant_018");
}
