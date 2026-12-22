# ADR 0016: Relay dentro do carteiro

**Status:** aceita. Muda a [ADR 0003](0003-outbox-transacional.md) só em onde o relay roda.

## Contexto

O relay (a triagem) lê a outbox e publica no RabbitMQ. Ele era um processo separado, com a mesma imagem do carteiro e outro comando.

A próxima etapa é a alta disponibilidade, em que cada processo passa a ter pelo menos duas réplicas. O relay consome pouco (0,05 núcleo a 300 eventos/s, `docs/capacity.md`), mas custaria mais dois pods, um PodDisruptionBudget e mais uma peça para operar.

Separar os dois também protegia pouco: sem o relay, nenhuma entrega nova sai, e sem o carteiro também não.

## Decisão

**O carteiro inicia o relay no mesmo processo.** `main-deliver.ts` chama `startRelay` e `startDeliveryWorker`, com o mesmo pool do Postgres e a mesma conexão com o RabbitMQ, cada um no seu canal.

- **A outbox continua.** A API ainda grava tudo numa transação, e quem publica ainda marca a linha só depois do confirm. A garantia da ADR 0003 não muda.
- **Várias réplicas são seguras:** o `FOR UPDATE SKIP LOCKED` impede que duas peguem a mesma linha.
- **No encerramento, o carteiro para antes do relay,** que ainda pode publicar as novas tentativas agendadas pelas últimas entregas. O que sobrar espera na outbox pela próxima réplica.
- **As duas funções continuam separadas no código,** e os testes de integração ainda param uma sem a outra.

## Alternativas consideradas

- **A API publicar direto no RabbitMQ:** acabaria com a outbox, mas uma queda entre o `COMMIT` e a publicação deixaria um evento aceito que nunca é entregue.
- **Usar o Postgres como fila:** acabaria também com o RabbitMQ, mas exigiria reescrever as filas de espera e a DLQ (ADR 0002 e 0005).
- **Manter o relay separado, com duas réplicas:** funciona, com mais pods e mais configuração para o mesmo resultado.

## Consequências

- Um Deployment, um alvo do Prometheus e um serviço do Compose a menos.
- O relay e o carteiro escalam juntos e caem juntos. Com uma réplica só, a queda do carteiro para também a publicação: os eventos esperam na outbox, e o alerta `HooklineOutboxStuck` dispara.
- Um processo do Node usa uma thread, agora dividida entre os dois trabalhos.
- As métricas da outbox passam a ter `service="deliver"`. Os painéis e os alertas não filtravam por `service="relay"`.
- **Num cluster que já existia,** `kubectl apply` não apaga o Deployment antigo: rode `kubectl -n hookline delete deployment relay` uma vez. O Argo CD o remove sozinho (`prune`). Enquanto os dois existem, nada se duplica.
