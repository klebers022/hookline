# Postgres fora do ar

**Alerta:** `HooklinePostgresReplicaMissing` (aviso). O primário tem menos de duas réplicas há 2 minutos.

**Uma instância fora não para nada:** se for uma réplica, o primário segue com a outra; se for o primário, uma réplica assume sozinha, e a API recusa eventos só durante a troca. **Com duas fora, as escritas param.** Os sinais são:

- os pedidos à API recebem erro (`502` ou `503`): o `/readyz` dela consulta o banco, e o Kubernetes a tira do Service;
- os logs da API e do carteiro mostram `Database connection lost` ou `ECONNREFUSED`;
- em seguida, `HooklineOutboxStuck` dispara.

## O que significa

O Postgres é o livro de registros: sem ele, o balcão não aceita eventos e o carteiro não registra tentativas. **Nada que já foi aceito se perde:**

- um commit só é confirmado depois de gravado em duas instâncias, e o operador só promove uma réplica que tenha, com certeza, tudo o que foi confirmado (ADR 17);
- um pedido sem resposta `202` não foi aceito, e o cliente reenvia com a mesma `Idempotency-Key`;
- o carteiro devolve a mensagem que não conseguiu registrar e tenta de novo, com espera crescente, sem limite de devoluções;
- o carteiro e a API sobrevivem à queda (#45) e reconectam sozinhos.

## Diagnóstico

```sh
# O estado geral, e quem é o primário
kubectl -n hookline get cluster.postgresql.cnpg.io postgres
kubectl -n hookline get pods -l cnpg.io/cluster=postgres -L cnpg.io/instanceRole -o wide
# O que o operador está fazendo
kubectl -n hookline describe cluster.postgresql.cnpg.io postgres
kubectl -n cnpg-system get pods
kubectl -n cnpg-system logs deploy/cnpg-controller-manager --since=15m
# Uma instância
kubectl -n hookline logs <pod> -c postgres
kubectl -n hookline logs <pod> -c postgres --previous
# As réplicas que o primário vê (sync_state "quorum" é o esperado)
kubectl -n hookline exec -c postgres <primário> -- psql -d hookline -c "SELECT application_name, state, sync_state, replay_lag FROM pg_stat_replication"
```

| O que aparece                                  | Leitura                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `Failing over` ou `Switchover in progress`     | a troca está em curso; espere                                                                                   |
| nenhum pod com o papel `primary` por minutos   | o operador não tem certeza de que uma réplica está completa, ou está fora; veja abaixo                          |
| uma instância `Pending`                        | o nó dela está fora ou drenado, e o volume está preso a ele; volta com o nó                                     |
| o primário no ar, mas os pedidos ficam parados | as duas réplicas estão fora, e cada commit espera por uma                                                       |
| `No space left on device`                      | volume cheio; veja abaixo                                                                                       |
| `OOMKilled`                                    | passou do limite de 512 Mi                                                                                      |
| uma réplica que nunca alcança o primário       | ficou para trás mais do que o primário guarda (1 GB de log), ou divergiu dele; precisa ser refeita, veja abaixo |

**Espaço em disco:**

```sh
kubectl -n hookline exec -c postgres <pod> -- df -h /var/lib/postgresql/data
```

## Ação

- **Troca em curso:** espere. Não apague outros pods: com duas instâncias fora, ninguém é promovido.
- **Sem primário por minutos:** traga de volta as instâncias que faltam (nó fora, `Pending`, operador parado). Quando duas respondem, o operador decide sozinho. Promover uma réplica à força é o último recurso, porque pode perder eventos aceitos.
- **As duas réplicas fora:** traga uma de volta, e as escritas seguem.
- **Disco cheio:** a retenção diária apaga a outbox publicada há mais de 7 dias e os eventos terminados há mais de 30. Rode-a agora, e aumente o volume se não for suficiente:

  ```sh
  kubectl -n hookline create job --from=cronjob/retention retention-manual
  ```

- **Réplica que precisa ser refeita:** confira que o primário e a outra réplica estão bem, e então apague **só a réplica** e o volume dela, com o [plugin do CloudNativePG](https://cloudnative-pg.io/documentation/current/kubectl-plugin/). O operador cria outra a partir do primário:

  ```sh
  kubectl cnpg destroy postgres <instância> -n hookline
  ```

- **Dados corrompidos ou apagados:** as réplicas têm o mesmo estrago. Veja [Restaurar o backup](restore.md).

## Confirmação

```sh
kubectl -n hookline get cluster.postgresql.cnpg.io postgres
```

Deve mostrar 3 instâncias prontas e `Cluster in healthy state`. Depois disso, as APIs voltam a ficar prontas, o carteiro esvazia a outbox, e as mensagens que ele devolveu são entregues. Os clientes que receberam erro durante a queda precisam reenviar; com a `Idempotency-Key`, não há duplicata.
