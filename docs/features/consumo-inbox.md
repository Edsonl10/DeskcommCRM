# Redução de leituras do Inbox

A lista e o histórico ficam no núcleo, em `/app/inbox`. Cada leitura gera registros de API e autenticação no Supabase. As contagens de abas e de etiquetas ampliam o custo de cada recarga. A mudança mantém as políticas de acesso, os dados de auditoria e a configuração de logs.

## Como funciona

- Lista, detalhe, histórico, contagens e contato usam a identidade validada por `loadAuthUser` na própria requisição. A verificação do proxy continua independente. Permanecem a validação no servidor com `getUser`, vínculo, suporte, organização ativa e RLS. Não há cache de permissões entre pedidos.
- Em primeiro plano, `useConversationsRealtime` mantém a janela de 150 ms da lista. O identificador do evento seleciona o detalhe a consultar. O conteúdo sempre vem da API. Se faltar o identificador, inclusive ao reconectar, o Inbox confere todos os detalhes ativos. `useMessagesRealtime` atualiza o histórico da conversa aberta imediatamente.
- As contagens de abas e Kanban pedidas pelo Realtime compartilham uma janela fixa de um segundo. Uma leitura em curso termina antes da atualização pendente. As ações manuais, como assumir e marcar como lida, mantêm sua invalidação direta.
- A aba oculta marca as leituras de tela para revalidação e suspende a verificação periódica da lista e do histórico. `useInboundMessageAlerts` segue recebendo avisos pelo próprio canal. Ao voltar, o React Query confere as consultas ativas invalidadas. A verificação de segurança reaproveita a leitura em andamento e continua detectando divergências quando o canal falha.
- A presença do atendente, os fluxos de envio, a fila compartilhada e as passagens entre atendimento automático e humano continuam nos mesmos caminhos. Não há novo evento de negócio, tela, dependência, parâmetro ou migração.

## Como conferir

Execute `pnpm exec vitest run hooks/inbox/consumoInbox.test.tsx hooks/inbox/recargaDasConversas.test.tsx tests/unit/inbox-autenticacao-unica.test.ts`. A simulação usa duas contagens, uma conversa aberta fora do filtro, lista e histórico. Compare o número de requisições antes e depois em condições iguais. Os testes também simulam falha de autenticação, empresa suspensa, consulta em andamento e retomada da conexão.

Em produção, compare períodos equivalentes por tráfego de mensagens e atividade da equipe, após as abas carregarem a nova versão. Verifique GET de autenticação, HEAD de conversas, respostas de erro e o volume diário de logs no painel de uso. O consumo acumulado no ciclo permanece contabilizado.
