import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const banco = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: banco.getUser },
    from: banco.from,
    rpc: banco.rpc,
  }),
}));

const rotas = [
  ["lista", () => import("@/app/api/v1/conversations/route")],
  ["contagens", () => import("@/app/api/v1/conversations/counts/route")],
  ["conversa", () => import("@/app/api/v1/conversations/[id]/route")],
  ["histórico", () => import("@/app/api/v1/conversations/[id]/messages/route")],
  ["contato", () => import("@/app/api/v1/contacts/[id]/route")],
] as const;
const pedido = new NextRequest("http://localhost/api/v1/conversations");
const params = Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" });

beforeEach(() => {
  vi.clearAllMocks();
  banco.getUser.mockResolvedValue({ data: { user: { id: "u" } }, error: null });
  banco.rpc.mockResolvedValue({ data: null, error: null });
  banco.from.mockImplementation((tabela: string) => {
    const resposta = {
      select: () => resposta,
      eq: () => resposta,
      is: () => resposta,
      order: () => resposta,
      maybeSingle: () => ({ data: null, error: null }),
      data:
        tabela === "user_organizations"
          ? [{ organization_id: "org", role: "agent", organizations: { status: "suspended" } }]
          : [],
      error: null,
    };
    return resposta;
  });
});

describe.each(rotas)("GET %s", (_nome, importar) => {
  it("recusa erro de autenticação mesmo com um usuário residual", async () => {
    const { GET } = await importar();
    banco.getUser.mockResolvedValueOnce({
      data: { user: { id: "u" } },
      error: { name: "AuthSessionMissingError", message: "Sessão ausente" },
    });
    expect((await GET(pedido, { params })).status).toBe(401);
    expect(banco.from).not.toHaveBeenCalled();
  });

  it("carrega a sessão uma vez por pedido e mantém os controles de vínculo e suspensão", async () => {
    const { GET } = await importar();
    const res = await GET(pedido, { params });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("org_suspended");
    expect(banco.getUser).toHaveBeenCalledTimes(1);
    expect(banco.from.mock.calls.map(([t]) => t)).toEqual([
      "platform_admins",
      "user_organizations",
    ]);
    expect(banco.rpc).toHaveBeenCalledWith("fn_support_context");
    banco.getUser.mockResolvedValueOnce({ data: { user: null }, error: null });
    expect((await GET(pedido, { params })).status).toBe(401);
    expect(banco.getUser).toHaveBeenCalledTimes(2);
    expect(banco.from).toHaveBeenCalledTimes(2);
  });
});
