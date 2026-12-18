import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { companySkills, companySkillSources, documents, issueDocuments, projectSkillSources } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startRunnerApiTestServer } from "../../__tests__/helpers/runner-api-server.js";
import { documentService } from "../documents.js";
import { createArtifactInstaller } from "./artifact-transfer.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";

// The authority binds the run with one joined heartbeat_runs/issues/agents read.
const RUN_BIND = /from "heartbeat_runs" inner join "issues"/;

describe("runner tool query budget", () => {
  let server: Awaited<ReturnType<typeof startRunnerApiTestServer>>;
  const oldSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = randomUUID();
    server = await startRunnerApiTestServer();
  }, 60000);
  afterAll(async () => {
    await server?.close();
    if (oldSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = oldSecret;
  });

  async function measuredAuthority(extra: Record<string, unknown> = {}) {
    const f = await server.fixture({ connectionScenario: "fresh" });
    const queries: string[] = [];
    const db = drizzle(server.db.$client, { schema: server.db._.fullSchema, logger: { logQuery: query => queries.push(query) } }) as typeof server.db;
    const authority = new PaperclipRunnerToolAuthority(db, { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      runId: f.runId, apiUrl: f.apiUrl, storage: f.storage, apiToolsEnabled: true, ...extra });
    const execute = async (tool: string, args: object) => {
      queries.length = 0;
      const result = await authority.execute({ tool, callId: randomUUID(), arguments: args }) as any;
      return { result, queries: [...queries] };
    };
    return { f, execute };
  }

  it("binds once and classifies skill visibility in one read for assigned skills", async () => {
    const f0 = await server.fixture();
    const companyId = f0.companyId;
    // A projects-scoped source with no project binding hides its skills.
    const [hiddenSource] = await server.db.insert(companySkillSources).values({ companyId, repositoryUrl: "https://example.invalid/h",
      fullName: "fixture/hidden", trackingRef: "main", accessScope: "projects" }).returning();
    await server.db.insert(companySkills).values([
      { companyId, key: "fixture/visible", slug: "visible", name: "Visible", markdown: "# Visible" },
      { companyId, key: "fixture/hidden", slug: "hidden", name: "Hidden", markdown: "# Hidden", accessSourceId: hiddenSource.id },
    ]);
    const skill = (key: string) => ({ key, runtimeName: key.split("/")[1], versionId: randomUUID(),
      bundle: { rootPath: "/nonexistent/bundle/root", digest: "d", manifestDigest: "m" } });
    const queries: string[] = [];
    const db = drizzle(server.db.$client, { schema: server.db._.fullSchema, logger: { logQuery: query => queries.push(query) } }) as typeof server.db;
    const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId: f0.agentId, issueId: f0.issueId, runId: f0.runId,
      apiUrl: f0.apiUrl, storage: f0.storage, apiToolsEnabled: true,
      runtimeContext: { skills: [skill("fixture/visible"), skill("fixture/hidden"), skill("fixture/unknown")] } as never });

    const listed = await authority.execute({ tool: "list_assigned_skills", callId: randomUUID(), arguments: {} }) as Array<{ key: string }>;
    // Hidden company skills are withheld; an assigned key with no company row is kept.
    expect(listed.map(entry => entry.key)).toEqual(["fixture/visible", "fixture/unknown"]);
    expect(queries.filter(query => RUN_BIND.test(query))).toHaveLength(1);
    expect(queries.filter(query => /from "company_skills"/.test(query))).toHaveLength(1);

    queries.length = 0;
    const denied = await authority.execute({ tool: "read_assigned_skill", callId: randomUUID(), arguments: { skill: "fixture/hidden" } });
    expect(denied).toMatchObject({ outcome: "failed", code: "runner_skill_not_assigned" });
    expect(queries.filter(query => RUN_BIND.test(query))).toHaveLength(1);
  });

  it("searches skills with one source read per visibility check", async () => {
    const { f, execute } = await measuredAuthority();
    const [boundSource] = await server.db.insert(companySkillSources).values({ companyId: f.companyId, repositoryUrl: "https://example.invalid/b",
      fullName: "fixture/bound", trackingRef: "main", accessScope: "projects" }).returning();
    await server.db.insert(projectSkillSources).values({ companyId: f.companyId, projectId: f.projectId, sourceId: boundSource.id,
      repositoryUrl: "https://example.invalid/b", trackingRef: "main", active: true, status: "ready" });
    const [hiddenSource] = await server.db.insert(companySkillSources).values({ companyId: f.companyId, repositoryUrl: "https://example.invalid/h",
      fullName: "fixture/hidden", trackingRef: "main", accessScope: "projects" }).returning();
    await server.db.insert(companySkills).values([
      { companyId: f.companyId, key: "fixture/open-helper", slug: "open-helper", name: "Open helper", markdown: "# Open" },
      { companyId: f.companyId, key: "fixture/bound-helper", slug: "bound-helper", name: "Bound helper", markdown: "# Bound", accessSourceId: boundSource.id },
      { companyId: f.companyId, key: "fixture/hidden-helper", slug: "hidden-helper", name: "Hidden helper", markdown: "# Hidden", accessSourceId: hiddenSource.id },
    ]);
    const { result, queries } = await execute("search_skills", { query: "helper" });
    expect(result.skills.map((skill: { key: string }) => skill.key).sort()).toEqual(["fixture/bound-helper", "fixture/open-helper"]);
    // Visibility is checked before and after the read. Each check reads the
    // sources with their bound projects in one query.
    expect(queries.filter(query => RUN_BIND.test(query))).toHaveLength(2);
    expect(queries.filter(query => /^select .* from "company_skills"/s.test(query))).toHaveLength(2);
    expect(queries.filter(query => /^select .* from "company_skill_sources"/s.test(query))).toHaveLength(2);
    expect(queries.filter(query => /^select .* from "project_skill_sources" where/s.test(query))).toHaveLength(0);
  });

  it("downloads an artifact with four authority checks and two host commands", async () => {
    const phases: string[] = [];
    const runner = { execute: async (input: { args?: string[] }) => {
      phases.push(JSON.parse(input.args!.at(-1)!).phase);
      return { exitCode: 0, signal: null, stdout: "ok", stderr: "", timedOut: false, pid: null, startedAt: null };
    } };
    const { f, execute } = await measuredAuthority({ executionTargetKind: "remote", workspaceRoot: "/remote/workspace",
      installRemoteArtifact: createArtifactInstaller("/remote/workspace", runner) });
    const bytes = Buffer.from("API escape hatch fixture\n");
    const { result, queries } = await execute("download_artifact", { artifactId: f.artifactId, destination: "sample-copy.txt",
      byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(result).toMatchObject({ outcome: "completed", artifactId: f.artifactId });
    expect(phases).toEqual(["prepare", "commit"]);
    // Before the storage read, after it, and after each host command.
    const binds = queries.flatMap((query, index) => RUN_BIND.test(query) ? [index] : []);
    expect(binds).toHaveLength(4);
    // The check the installer reuses follows the "started" audit insert, so
    // no wait separates it from the installer's first host write.
    const startedAudit = queries.findIndex(query => /^insert into "activity_log"/.test(query));
    expect(startedAudit).toBeGreaterThan(binds[0]!);
    expect(startedAudit).toBeLessThan(binds[1]!);
  });

  it("binds once for get_identity", async () => {
    const { f, execute } = await measuredAuthority();
    const { result, queries } = await execute("get_identity", {});
    expect(result).toMatchObject({ agent: { id: f.agentId }, responsibleUser: { id: f.responsibleUserId } });
    expect(queries.filter(query => RUN_BIND.test(query))).toHaveLength(1);
  });

  it("does not re-bind a read API call before its pre-dispatch authority check", async () => {
    const { f, execute } = await measuredAuthority();
    const { result, queries } = await execute("call_api", { operationId: "GET /api/issues/{id}", pathParams: { id: f.blockerId } });
    expect(result).toMatchObject({ ok: true, status: 200 });
    // Dispatch bind, pre-dispatch recheck, and the response-capture rechecks.
    // The removed binds were back-to-back repeats with no I/O between them.
    expect(queries.filter(query => RUN_BIND.test(query)).length).toBeLessThanOrEqual(4);
  });

  it("scopes active-task document reads to the run's company", async () => {
    const { f, execute } = await measuredAuthority();
    const read = await execute("read_document", { key: "notes" });
    expect(read.result).toMatchObject({ document: { key: "notes" } });
    const documentRead = read.queries.find(query => /from "issue_documents"/.test(query))!;
    expect(documentRead).toMatch(/"issue_documents"\."company_id" = \$/);
    const listed = await execute("list_documents", {});
    expect(listed.result.documents.map((document: { key: string }) => document.key)).toContain("notes");
    expect(listed.queries.find(query => /from "issue_documents"/.test(query))).toMatch(/"issue_documents"\."company_id" = \$/);

    // A company filter withholds a link whose company does not match.
    const service = documentService(server.db);
    expect(await service.getIssueDocumentByKey(f.issueId, "notes", { companyId: f.foreignCompanyId })).toBeNull();
    expect(await service.getIssueDocumentByKey(f.issueId, "notes", { companyId: f.companyId })).toMatchObject({ key: "notes" });
  });

  it("finds the existing document by company, issue and key when writing", async () => {
    const { f, execute } = await measuredAuthority();
    const current = await documentService(server.db).getIssueDocumentByKey(f.issueId, "notes");
    const written = await execute("write_document", { key: "notes", title: "Fixture notes", body: "Updated body.",
      baseRevisionId: current!.latestRevisionId, idempotencyKey: randomUUID() });
    expect(written.result).toMatchObject({ disposition: "applied", created: false, document: { key: "notes", body: "Updated body." } });
    const existingRead = written.queries.find(query => /from "issue_documents" inner join "documents"/.test(query))!;
    expect(existingRead).toMatch(/"issue_documents"\."company_id" = \$/);
    const [link] = await server.db.select().from(issueDocuments).innerJoin(documents, eq(documents.id, issueDocuments.documentId))
      .where(eq(issueDocuments.issueId, f.issueId));
    expect(link.documents.latestBody).toBe("Updated body.");
  });
});
