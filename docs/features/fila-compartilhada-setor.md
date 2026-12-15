# Fila compartilhada por setor

Em **Inbox → Aguardando**, cada atendente encontra as conversas distribuídas a ele que aguardam aceite e as conversas humanas sem dono dos seus setores ativos. O selo **Fila do setor** identifica a segunda situação. A busca, os filtros, a paginação por tempo de espera e os contadores usam a mesma regra. A distribuição manual continua disponível. Conversas sem departamento exigem triagem pela gestão.

- O cliente sem dono aparece para os membros do setor inclusive antes do processamento de distribuição. Contatos pessoais, grupos, atendimentos encerrados e conversas sob comando da IA ficam fora da fila compartilhada.
- O serviço de distribuição mantém o rodízio ou a menor carga. Com **Só online** ativo, disponibilidade e sinal do navegador nos últimos três minutos são obrigatórios. Sem esse filtro, o setor pode distribuir para membros offline quando também houver candidato disponível e presente. Se todos estiverem ausentes ou indisponíveis, a fila é compartilhada em ambos os modos. A decisão de plantão permanece intacta.
- Ao faltar candidato, a função de distribuição grava `shared_waiting` e o resultado do evento fica registrado em `event_log.metadata.outcome`. O retorno de um atendente e uma repetição do evento preservam a espera compartilhada. A reserva é limpa ao atribuir, trocar de setor ou iniciar outro episódio.
- O botão **Assumir** usa a atribuição transacional com a expectativa de conversa livre. O primeiro aceite vence, gera o registro de atribuição e leva a conversa a **Ativos** do responsável. O segundo recebe conflito. A consulta de gestão e as permissões globais explícitas continuam válidas. A equipe precisa assumir antes de responder pela fila.
- A política de leitura considera o vínculo atual. Quando o aceite remove o acesso de outro atendente, o Realtime pode omitir a alteração. A lista em foco revalida os resultados com fila compartilhada a cada dez segundos. O servidor valida o aceite imediatamente.

## Implantação e conferência

Aplicar a migração 9011 antes de iniciar o aplicativo e o serviço de distribuição atualizados. O procedimento de atualização deve preservar as demais personalizações instaladas. Para reverter, voltar às imagens anteriores e restaurar as definições de leitura, escrita e distribuição de 9009, 9003 e 9005, respectivamente, antes de remover o gatilho novo e as funções que ele usa. Preservar as atribuições reais.

Em homologação, usar dois atendentes do mesmo setor e um de outro. Testar ausência, retorno, aceite simultâneo e entrada com atendente disponível. Conferir a contagem e o selo no Inbox, o histórico de atribuição e as permissões de leitura em outra sessão. Os casos do banco estão em `tests/invariants/department-routing.test.ts`.
