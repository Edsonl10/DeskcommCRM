import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeQueryClient } from "@/lib/query/client";
import { useConversationCounts } from "./useConversationCounts";
import { useContagensKanban } from "./useInboxKanban";
import { useConversationsRealtime } from "./useConversationsRealtime";
import { useConversation } from "./useConversation";
import { useMessagesRealtime } from "./useMessagesRealtime";

const fake = vi.hoisted(() => ({
  ultimaEntrega: { current: null },
  canais: new Map<string, (payload: unknown) => void>(),
  get: vi.fn(async (url: string) => {
    if (url.includes("kanban_tags")) return { data: { kanban: [] } };
    if (url.endsWith("counts")) return { data: { waiting: 2 } };
    if (url.endsWith("/aberta")) return { data: { id: "aberta" } };
    return { data: [] };
  }),
}));
vi.mock("@/lib/api/client", () => ({ apiClient: { get: fake.get } }));
vi.mock("@/components/feedback/ApiErrorToast", () => ({ showApiError: vi.fn() }));
vi.mock("@/hooks/realtime/useRealtimeChannel", () => ({
  useRealtimeChannel: (opts: { name: string; onChange: (p: unknown) => void }) => {
    fake.canais.set(opts.name, opts.onChange);
    return { status: "subscribed", ultimaEntrega: fake.ultimaEntrega };
  },
}));

const passar = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const filtros = {};
let visibilidade: DocumentVisibilityState;
function visivel(estado: DocumentVisibilityState) {
  visibilidade = estado;
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}
function evento(id: string) {
  fake.canais.get("inbox-org")!({ eventType: "UPDATE", new: { id } });
}
function pedidos() {
  return fake.get.mock.calls.map(([url]) => url.split("?")[0]?.split("/").pop()).sort();
}
async function montar() {
  const qc = makeQueryClient();
  renderHook(
    () => {
      useConversationsRealtime(filtros, "org");
      useConversation("aberta", true);
      useMessagesRealtime("aberta");
      useConversationCounts("org");
      useContagensKanban("org", filtros, ["arte"]);
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    },
  );
  await passar(10);
  expect(pedidos()).toEqual(["aberta", "conversations", "counts", "counts", "messages"]);
  fake.get.mockClear();
  return qc;
}

beforeEach(() => {
  vi.useFakeTimers();
  visibilidade = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilidade);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fake.get.mockClear();
  fake.canais.clear();
});

describe("leituras do Inbox sem perder a atualização", () => {
  it("agrupa eventos ocultos e confere cada recurso uma vez ao voltar", async () => {
    await montar();
    visivel("hidden");
    for (let i = 0; i < 4; i++) {
      evento("aberta");
      fake.canais.get("messages-aberta")!({ eventType: "INSERT" });
      await passar(15_000);
    }
    expect(pedidos()).toEqual([]);
    visivel("visible");
    await passar(1500);
    expect(pedidos()).toEqual(["aberta", "conversations", "counts", "counts", "messages"]);
  });

  it("mantém lista ao vivo e agrupa contadores sem reler o detalhe de outra conversa", async () => {
    await montar();
    for (let i = 0; i < 3; i++) {
      evento("outra");
      await passar(220);
    }
    expect(pedidos()).toEqual(["conversations", "conversations", "conversations"]);
    await passar(700);
    expect(pedidos()).toEqual([
      "conversations",
      "conversations",
      "conversations",
      "counts",
      "counts",
    ]);
  });

  it("preserva o detalhe da conversa afetada na mesma rajada e ressincroniza após reconectar", async () => {
    await montar();
    evento("outra");
    evento("aberta");
    await passar(1300);
    expect(pedidos()).toEqual(["aberta", "conversations", "counts", "counts"]);
    fake.get.mockClear();
    fake.canais.get("inbox-org")!({ tipo: "reassinado" });
    await passar(1300);
    expect(pedidos()).toEqual(["aberta", "conversations", "counts", "counts"]);
  });

  it("revalida mesmo ao voltar antes dos 30 segundos de validade do cache", async () => {
    await montar();
    evento("aberta");
    visivel("hidden");
    await passar(1200);
    expect(pedidos()).toEqual([]);
    visivel("visible");
    await passar(50);
    expect(pedidos()).toEqual(["aberta", "conversations", "counts", "counts", "messages"]);
  });

  it("uma leitura anterior ao evento não apaga a pendência da aba oculta", async () => {
    const qc = await montar();
    const chave = ["conversation", "aberta"];
    let terminar!: () => void;
    fake.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          terminar = () => resolve({ data: { id: "antiga" } });
        }),
    );
    void qc.refetchQueries({ queryKey: chave });
    await passar(10);
    visivel("hidden");
    evento("aberta");
    terminar();
    await passar(100);
    expect(qc.getQueryState(chave)?.isInvalidated).toBe(true);
    fake.get.mockClear();
    visivel("visible");
    await passar(50);
    expect(pedidos().filter((p) => p === "aberta")).toHaveLength(1);
    expect(qc.getQueryData(chave)).toEqual({ id: "aberta" });
  });

  it("não cancela uma contagem em andamento e faz a leitura pendente assim que ela termina", async () => {
    const qc = await montar();
    let terminar!: () => void;
    fake.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          terminar = () => resolve({ data: { waiting: 3 } });
        }),
    );
    void qc.refetchQueries({ queryKey: ["conversation-counts", "org"] });
    await passar(10);
    evento("outra");
    await passar(1150);
    expect(pedidos()).toEqual(["conversations", "counts"]);
    terminar();
    await passar(200);
    expect(pedidos()).toEqual(["conversations", "counts", "counts", "counts"]);
  });

  it("não depende de Realtime para recuperar mensagens e lista enquanto visível", async () => {
    await montar();
    await passar(46_000);
    expect(pedidos()).toEqual(["conversations", "counts", "counts", "messages"]);
  });
});
