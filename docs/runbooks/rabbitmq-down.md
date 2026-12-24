# RabbitMQ fora do ar

**Alerta:** `HooklineRabbitMQNodeDown` (aviso). O Prometheus não consegue ler as métricas de um dos três nós há 2 minutos.

**Um nó fora não para nada:** cada fila tem uma cópia nos três, e dois formam a maioria. **Com dois fora, as filas param.** Os sinais são:

- os carteiros ficam `0/1` (o `/readyz` deles depende da conexão com o RabbitMQ);
- os logs mostram reconexões ao broker;
- `HooklineOutboxStuck` dispara em 2 a 3 minutos.

## O que significa

O RabbitMQ é a esteira. Sem a maioria dos nós, nada sai para entrega, mas **a API continua aceitando eventos**, porque grava só no Postgres. Tudo fica guardado na outbox, e o carteiro publica quando a esteira voltar.

**As mensagens que já estavam nas filas sobrevivem:** as filas são quorum, gravadas em disco. As que estavam com um carteiro sem `ack` voltam para a fila e são deduplicadas pela tentativa registrada no banco.

## Diagnóstico

```sh
kubectl -n hookline get pods -l app.kubernetes.io/name=rabbitmq -o wide
kubectl -n hookline logs <pod>
kubectl -n hookline logs <pod> --previous
# Quem está no cluster, e quem lidera e copia a fila principal
kubectl -n hookline exec sts/rabbitmq -c rabbitmq -- rabbitmqctl cluster_status
kubectl -n hookline exec sts/rabbitmq -c rabbitmq -- rabbitmq-queues quorum_status deliveries.ready
kubectl -n hookline exec sts/rabbitmq -c rabbitmq -- rabbitmq-diagnostics alarms
```

| O que aparece                                                    | Leitura                                                                                                                                        |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| reinícios e `CrashLoopBackOff`                                   | veja `logs --previous`; um erro de permissão no `.erlang.cookie` já aconteceu na fase 6, com o `fsGroup` deixando o arquivo legível pelo grupo |
| alarme de memória ou de disco                                    | o RabbitMQ bloqueia quem publica até o alarme passar                                                                                           |
| `Startup probe failed`                                           | a inicialização demora; ele tem até 5 minutos                                                                                                  |
| um pod `Pending`                                                 | o nó do Kubernetes dele está drenado ou fora do ar; o pod não muda de nó, porque o volume está preso ali                                       |
| `rabbitmq-1` ou `-2` não fica pronto, tentando entrar no cluster | `rabbitmq-0` está fora, ou a rede entre os nós (portas 4369 e 25672) está bloqueada                                                            |

## Ação

- **Nó do Kubernetes drenado:** `kubectl uncordon <nó>`. O pod volta e recebe o que perdeu. Até lá, não drene outro.
- **Reiniciando sozinho:** espere a `startupProbe` passar. O carteiro reconecta sozinho.
- **Alarme de disco:** veja as filas maiores. A DLQ guarda mensagens por 30 dias, e uma DLQ muito grande ocupa disco:

  ```sh
  kubectl -n hookline exec sts/rabbitmq -c rabbitmq -- rabbitmqctl list_queues name messages
  ```

  Não apague a DLQ: o banco é a fonte da verdade, mas a DLQ é o registro do que morreu. Se for preciso liberar espaço, aumente o volume.

- **Volume de um nó perdido:** as filas continuam nos outros dois, mas **não deixe o pod subir com o volume vazio sem antes tirar o nó antigo do cluster**. O `rabbitmq-0` é o caso mais delicado: vazio, ele começa um cluster novo, separado dos outros. Pare e siga a documentação do RabbitMQ sobre troca de nó (`rabbitmqctl forget_cluster_node` e `rabbitmq-queues grow`). Este caso não foi ensaiado aqui.

- **Volume de dois ou três nós perdido (filas apagadas):** o banco continua sabendo de cada entrega, mas as mensagens que estavam nas filas sumiram, e essas entregas ficam paradas em `pending` ou `retrying`. Liste-as:

  ```sql
  SELECT status, count(*) FROM deliveries
  WHERE status IN ('pending', 'retrying') GROUP BY 1;
  ```

  **Limitação conhecida:** ainda não há um comando que reenfileire essas entregas. Elas precisam de uma linha nova na outbox, e isso não deve ser feito com SQL à mão. Até existir esse comando, é o caso a evitar.

## Confirmação

Os três pods do RabbitMQ ficam `1/1`, o carteiro também, a outbox esvazia e as filas voltam a se mover no painel "Mensagens por fila".
