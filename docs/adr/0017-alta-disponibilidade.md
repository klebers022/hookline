# ADR 0017: Alta disponibilidade, em etapas

**Status:** aceita. As etapas 1 (aplicação) e 2 (RabbitMQ) estão feitas; o Postgres vem na etapa 3.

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

**Etapa 2: RabbitMQ com três nós.**

- **Três, e não dois:** uma fila quorum só anda com a maioria das cópias. Com dois nós, perder um pararia tudo, como antes.
- **Cada fila tem uma cópia em cada nó.** As filas já eram quorum (ADR 0005), então o código e a topologia não mudaram. Se uma fila nascer antes de os três entrarem no cluster, o RabbitMQ completa as cópias sozinho.
- **Um por nó do Kubernetes, com `podAntiAffinity` obrigatória.** Aqui ela é a escolha certa: duas cópias no mesmo nó cairiam juntas, e o volume já prende o pod ao nó.
- **Os nós se acham por nome.** O `rabbitmq-0` começa o cluster, e os outros tentam entrar nele até conseguir. Desde a versão 4.1, isso não precisa de permissão na API do Kubernetes.
- **Um Service para os clientes e outro para os nós:** o `rabbitmq` leva o carteiro a qualquer nó pronto, e o `rabbitmq-nodes` dá um nome fixo a cada um.
- **O cookie do Erlang vem de um Secret,** copiado por um init container para um arquivo que só o RabbitMQ lê. As portas entre os nós só abrem para eles.
- **Um nó só para quando as filas podem ficar sem ele.** O `preStop` espera até um minuto por isso, para uma atualização não parar o segundo enquanto o primeiro ainda recebe o que perdeu.

Num ensaio com três contêineres e a mesma configuração, a fila voltou a aceitar mensagens 70 ms depois da morte do líder, e nenhuma das 201 mensagens se perdeu. O `pnpm k8s:ha-test` apaga o líder da fila, drena um nó com o RabbitMQ dele e exige que uma entrega saia com esse nó fora.

## Alternativas consideradas

- **Só aumentar as réplicas, sem espalhar:** as duas podem cair no mesmo nó, e perdê-lo derruba o processo inteiro.
- **`podAntiAffinity` obrigatória na aplicação:** também separa, mas deixa um pod sem lugar quando sobra um nó só.
- **RabbitMQ Cluster Operator:** a forma que o RabbitMQ recomenda no Kubernetes. Para um cluster fixo de três nós, soma um controlador e CRDs, e esconde o mecanismo que este projeto quer mostrar.
- **HorizontalPodAutoscaler:** resolve carga, não disponibilidade, e a carga da demonstração não pede.
- **Limite de envio exato, no Redis:** continua não valendo mais um serviço (ADR 0008).

## Consequências

- Perder um pod da aplicação, ou drenar o nó dele, não gera erro para o cliente.
- Perder um nó do RabbitMQ não para as entregas. Perder dois para as filas até um voltar; a API continua aceitando, e os eventos esperam na outbox.
- **Ainda para tudo:** o Postgres, com um pod e o volume preso ao nó. Isso muda na etapa 3.
- **O teste cobre saídas ordenadas.** Um nó que morre sem aviso ainda recebe pedidos até o Kubernetes notar, em cerca de 40 s, e as réplicas dele só são recriadas depois de 5 minutos. A outra atende enquanto isso, mas parte dos pedidos pode falhar.
- O Traefik, a observabilidade e o armazenamento do backup continuam com uma réplica.
- Os três nós são contêineres na mesma máquina: isso prova a troca entre nós, não a queda da máquina.
- **Um cluster criado antes da etapa 2 precisa ser recriado** (`pnpm k8s:down` e `pnpm k8s:up`), o que apaga os dados dele. O Kubernetes não deixa mudar esses campos do StatefulSet, e as filas antigas pertencem a um nome de nó que deixou de existir. O `pnpm k8s:up` confere isso e para antes de mudar qualquer coisa. O Argo CD não confere: num cluster antigo, a sincronização falha.
- Três nós do RabbitMQ gastam cerca de 400 MB parados, contra 130 MB de um.
