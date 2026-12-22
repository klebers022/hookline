# Processo fora do ar

**Alerta:** `HooklineProcessDown` (crítico). O Prometheus não consegue ler as métricas de um processo do Hookline (API ou carteiro) há 1 minuto.

## O que significa

O processo caiu, está travado ou não é alcançável pela rede. Cada um tem duas réplicas em nós diferentes, então perder uma só reduz a folga. O efeito abaixo é o de perder as duas:

| Processo | Efeito                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| API      | o cliente recebe erro e precisa reenviar                                                                      |
| carteiro | nenhuma entrega sai; os eventos continuam sendo aceitos ([Outbox parada](outbox-stuck.md) dispara em seguida) |

## Diagnóstico

```sh
kubectl -n hookline get pods -o wide
kubectl -n hookline describe pod <pod>
kubectl -n hookline logs <pod> --previous
```

| O que aparece                                 | Leitura                                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `CrashLoopBackOff`                            | o processo cai ao iniciar; o motivo está em `logs --previous` (variável de ambiente faltando, migração não aplicada, segredo errado) |
| `OOMKilled` em `describe`                     | passou do limite de memória                                                                                                          |
| reinícios por `Liveness probe failed`         | o processo travou e o Kubernetes o reiniciou; veja o que ele fazia antes nos logs                                                    |
| `Pending`                                     | sem recursos no nó, ou volume não montado                                                                                            |
| pod `Running` e pronto, mas o alerta continua | a NetworkPolicy ou o Prometheus; veja a página Targets do Prometheus                                                                 |

## Ação

- **Na maioria dos casos o Kubernetes já está reiniciando o processo.** Confirme que ele voltou.
- **Cai ao iniciar depois de uma versão nova:** [Voltar uma versão](rollback.md).
- **`OOMKilled` repetido:** veja o painel "Memória (RSS)" para saber se é vazamento (sobe sem parar) ou carga. Aumentar o limite é um paliativo, e a mudança entra por PR.
- **Travado sem reiniciar:** reinicie à mão. É seguro para os dois:

  ```sh
  kubectl -n hookline rollout restart deploy/<api|deliver>
  ```

## Confirmação

`kubectl -n hookline get pods` mostra todos `1/1 Running`, e o painel "No ar" volta a 1 para cada processo. Se os dois carteiros ficaram fora por um tempo, espere um pico de entregas.
