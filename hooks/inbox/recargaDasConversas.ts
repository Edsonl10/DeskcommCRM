import type { QueryClient } from "@tanstack/react-query";

/**
 * A RECARGA QUE O REALTIME PEDE, AGRUPADA — e sem cancelar a busca em voo.
 *
 * Uma única mensagem que chega gera uma RAJADA de eventos (o INSERT em
 * `messages` e várias escritas em `conversations`), e cada evento invalidava
 * `["conversations"]` na hora. `invalidateQueries` cancela a busca em curso
 * (`cancelRefetch` é o padrão), então a rajada virava várias buscas da lista,
 * cada uma cancelando a anterior — no trace do CI, 5 GET em 5ms.
 *
 * O que isto NÃO é: a causa da falha intermitente do e2e
 * `encerramento-atendimento`. O controle aprovado (run 37329560310) tem a
 * MESMA rajada de 5 GET cancelados e passou; o que separou a falha (run
 * 37320609105) foi o servidor respondendo em ~4s pedidos que nunca são
 * cancelados. O ganho aqui é menos carga, não o conserto daquela asserção.
 *
 * Duas regras, e as duas importam:
 *  - a rajada vira UMA busca, que começa depois da janela;
 *  - se já há busca da lista em voo, ESPERA ela terminar e só então recarrega.
 *    Cancelar perde a resposta; não recarregar perde a escrita que chegou
 *    depois de ela começar.
 *
 * Também recarrega `["conversation", id]` — a conversa aberta que NÃO está na
 * aba atual (fechada, de outro filtro) vem só dessa busca, e nenhum evento a
 * alcançava: ela ficava velha até um F5.
 *
 * Por QueryClient, e não por hook: os dois canais do inbox (lista e mensagens)
 * pedem a mesma recarga, e agrupar só um deles deixaria o outro cancelando.
 */
const JANELA_MS = 150;
const JANELA_CONTAGENS_MS = 1_000;

type Lote = { ids: Set<string> | null };
const agendadas = new WeakMap<QueryClient, Lote>();
const contagens = new WeakMap<QueryClient, ReturnType<typeof setTimeout>>();

/**
 * As consultas do Inbox voltam a buscar ao receber foco. Uma leitura anterior
 * ao evento não pode apagar a invalidação durante a espera. Cancelar aqui
 * afeta só essas leituras de tela, nunca envio, notificações ou o canal.
 */
export function invalidarLeituraDoInbox(qc: QueryClient, queryKey: readonly unknown[]) {
  if (document.visibilityState === "hidden") {
    if (qc.isFetching({ queryKey })) void qc.cancelQueries({ queryKey });
    void qc.invalidateQueries({ queryKey, refetchType: "none" });
    return;
  }
  void qc.invalidateQueries({ queryKey });
}

export function agendarRecargaDasConversas(qc: QueryClient, id?: string): void {
  if (document.visibilityState === "hidden") {
    agendadas.delete(qc);
    clearTimeout(contagens.get(qc));
    contagens.delete(qc);
    invalidarLeituraDoInbox(qc, ["conversations"]);
    invalidarLeituraDoInbox(qc, ["conversation-counts"]);
    invalidarLeituraDoInbox(qc, ["conversation"]);
    return;
  }

  const anterior = agendadas.get(qc);
  if (anterior) {
    if (id) anterior.ids?.add(id);
    else anterior.ids = null;
  } else {
    const lote = { ids: id ? new Set([id]) : null };
    agendadas.set(qc, lote);
    setTimeout(() => descarregar(qc, lote), JANELA_MS);
  }

  // Uma contagem pode fazer duas leituras por etiqueta, além das abas.
  // Janela fixa desde o primeiro evento para não adiar sob tráfego contínuo.
  if (!contagens.has(qc)) {
    contagens.set(
      qc,
      setTimeout(() => contar(qc), JANELA_CONTAGENS_MS),
    );
  }
}

function contar(qc: QueryClient): void {
  if (qc.isFetching({ queryKey: ["conversation-counts"] })) {
    contagens.set(
      qc,
      setTimeout(() => contar(qc), JANELA_MS),
    );
    return;
  }
  contagens.delete(qc);
  invalidarLeituraDoInbox(qc, ["conversation-counts"]);
}

function descarregar(qc: QueryClient, lote: Lote): void {
  if (agendadas.get(qc) !== lote) return;
  if (qc.isFetching({ queryKey: ["conversations"] }) > 0) {
    setTimeout(() => descarregar(qc, lote), JANELA_MS);
    return;
  }
  agendadas.delete(qc);
  invalidarLeituraDoInbox(qc, ["conversations"]);
  if (!lote.ids) invalidarLeituraDoInbox(qc, ["conversation"]);
  else for (const id of lote.ids) invalidarLeituraDoInbox(qc, ["conversation", id]);
}
