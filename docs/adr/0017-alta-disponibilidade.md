# ADR 0017: Alta disponibilidade, em etapas

**Status:** aceita. A etapa 1 (aplicação) está feita; RabbitMQ e Postgres vêm nas etapas 2 e 3.

## Contexto

A [ADR 0012](0012-kubernetes-com-k3s.md) aceitou, na v1, um pod de cada peça, com exceção da API. Se um caía, o Kubernetes o recriava, e nada aceito se perdia, mas havia uma parada: sem o painel, por onde todo pedido passa, nem a API era alcançada.

## Decisão

**Tirar os pontos únicos de falha em três etapas:** a aplicação, depois o RabbitMQ, depois o Postgres. Cada uma entra e vale sozinha.

**Etapa 1: duas réplicas da API, do carteiro e do painel.**

- **Uma por nó.** O cluster local passa a ter três nós, e `topologySpreadConstraints` impede que as duas réplicas de um processo fiquem no mesmo. Um nó drenado ou fora do ar não entra na conta (`nodeTaintsPolicy: Honor`), então o último nó de pé recebe as duas, em vez de deixar uma esperando.
- **PodDisruptionBudget em cada um:** drenar um nó nunca tira as duas réplicas ao mesmo tempo.
- **O painel ganha a pausa de 5 s no `preStop`** que a API já tinha, para o Traefik deixar de mandar pedidos antes de o nginx sair.
- **Os carteiros dividem o trabalho sem repeti-lo:** as linhas da outbox são travadas com `SKIP LOCKED`, e o RabbitMQ entrega cada mensagem a um só (ADR 0004 e 0016).
- **O limite de envio por endpoint cai para 25 por segundo em cada carteiro,** porque ele é contado por processo (ADR 0008). O total continua 50.

**`pnpm k8s:ha-test` prova isso.** Ele envia 20 eventos por segundo enquanto apaga um pod de cada processo e drena um nó da aplicação, sem repetir nenhum pedido.

| Réplicas | Pedidos aceitos | Pedidos com erro |
| -------- | --------------- | ---------------- |
| 2        | 570             | 0                |
| 1        | 442             | 94               |

## Alternativas consideradas

- **Só aumentar as réplicas, sem espalhar:** as duas podem cair no mesmo nó, e perdê-lo derruba o processo inteiro.
- **`podAntiAffinity` obrigatória:** também separa, mas deixa um pod sem lugar quando sobra um nó só.
- **HorizontalPodAutoscaler:** resolve carga, não disponibilidade, e a carga da demonstração não pede.
- **Limite de envio exato, no Redis:** continua não valendo mais um serviço (ADR 0008).

## Consequências

- Perder um pod da aplicação, ou drenar o nó dele, não gera erro para o cliente.
- **Ainda param tudo:** o Postgres e o RabbitMQ, com um pod cada e o volume preso ao nó. Drenar o nó de um deles interrompe o serviço até ele voltar, e isso muda nas etapas 2 e 3.
- **O teste cobre saídas ordenadas.** Um nó que morre sem aviso ainda recebe pedidos até o Kubernetes notar, em cerca de 40 s, e as réplicas dele só são recriadas depois de 5 minutos. A outra atende enquanto isso, mas parte dos pedidos pode falhar.
- O Traefik, a observabilidade e o armazenamento do backup continuam com uma réplica.
- Os três nós são contêineres na mesma máquina: isso prova a troca entre nós, não a queda da máquina.
- Um cluster criado antes desta etapa tem dois nós, o que basta para as duas réplicas.
