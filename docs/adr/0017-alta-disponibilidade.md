# ADR 0017: Alta disponibilidade, em etapas

**Status:** aceita. As três etapas estão feitas: aplicação, RabbitMQ e Postgres.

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

**Etapa 3: Postgres com um primário e duas réplicas.**

- **Quem cuida é um operador, o CloudNativePG.** O RabbitMQ elege um líder sozinho; o Postgres não. Alguém de fora precisa notar a queda, garantir que o primário antigo parou, escolher a réplica e refazer o antigo como réplica. Errar um desses passos deixa dois primários ou perde dados, e escrever isso à mão seria pior do que esconder o mecanismo. Isso revê a escolha da ADR 0012.
- **Um commit só é confirmado depois de gravado em duas instâncias** (`ANY 1`, `dataDurability: required`). Um evento aceito com `202` sobrevive à perda do primário. Como qualquer das duas réplicas serve, perder uma não para as escritas.
- **Na dúvida, ninguém é promovido** (`failoverQuorum`). O operador só promove quando tem certeza de que uma réplica recebeu tudo o que foi confirmado. Entre ficar fora do ar e perder um evento aceito, o Hookline fica fora do ar.
- **Uma instância por nó, cada uma com o seu volume.** O endereço é o Service `postgres-rw`, que segue o primário. Nada lê das réplicas, então os Services de leitura ficam desligados.
- **O operador tem duas cópias, em nós diferentes.** É ele quem promove: com uma só, perder o nó que tem o operador e o primário deixaria o banco parado até o Kubernetes recriar o operador, minutos depois.
- **O `pnpm k8s:up` instala o operador, com a versão fixa, e não o Argo CD.** Ele cria recursos do cluster inteiro, que o projeto `hookline` do Argo CD proíbe de propósito (ADR 0013).
- **O backup diário continua** (ADR 0014). Réplica não é backup: um `DELETE` errado chega às três na hora.
- **O compose e os testes de integração seguem com um Postgres simples.** No código, além do endereço, só mudou o tempo limite para conectar.

O `pnpm k8s:ha-test` drena um nó com uma réplica, sem aceitar nenhum erro. Depois tira o primário duas vezes, em ordem e à força: mede quanto tempo a API fica sem aceitar eventos, reprova acima de 60 s e confere que cada evento aceito foi entregue. O teste de caos também mata o primário.

Medido no CI em 24 de dezembro de 2026, a 20 eventos por segundo:

| Como o primário saiu                 | Sem aceitar eventos | Aceitos | Com erro |
| ------------------------------------ | ------------------- | ------- | -------- |
| Em ordem                             | 6,6 s               | 383     | 37       |
| À força (`--force --grace-period=0`) | 6,5 s               | 381     | 35       |

Os 1.680 eventos aceitos no teste inteiro foram entregues. **Os dois tempos quase iguais pedem cuidado:** o segundo ficou abaixo dos 15 s que a réplica espera quando o primário some sem avisar. O mais provável é que, mesmo apagado à força, o Postgres ainda tenha conseguido encerrar e liberar o lugar. Esses números valem para a perda do pod, não para a de um nó inteiro.

**Em 2 das 10 primeiras trocas no CI, a parada passou de 70 s** (72,5 s em ordem e 75,2 s à força), e o teste reprovou. No caso investigado, a réplica assumiu nos mesmos poucos segundos; quem demorou foi a API. O pool de conexões não tinha tempo limite, e uma tentativa que saía para o endereço antigo bem na hora da troca ficava sem resposta por mais de um minuto. Com as vagas do pool presas assim, nenhum evento entrava. É a explicação que combina com os logs, e um teste reproduz a espera. Agora uma conexão que não responde em 5 s é abandonada, e a tentativa seguinte já encontra o primário novo.

## Alternativas consideradas

- **Só aumentar as réplicas, sem espalhar:** as duas podem cair no mesmo nó, e perdê-lo derruba o processo inteiro.
- **`podAntiAffinity` obrigatória na aplicação:** também separa, mas deixa um pod sem lugar quando sobra um nó só.
- **RabbitMQ Cluster Operator:** a forma que o RabbitMQ recomenda no Kubernetes. Para um cluster fixo de três nós, soma um controlador e CRDs, e esconde o mecanismo que este projeto quer mostrar.
- **Patroni, sem operador:** faz a mesma eleição, mas pede uma imagem própria e a configuração de cada peça à mão.
- **Réplicas no StatefulSet, com promoção à mão:** guarda uma cópia, mas a troca espera por uma pessoa.
- **Replicação assíncrona:** cada commit é mais rápido, mas os últimos eventos aceitos podem se perder na troca, o que quebra a promessa principal.
- **HorizontalPodAutoscaler:** resolve carga, não disponibilidade, e a carga da demonstração não pede.
- **Limite de envio exato, no Redis:** continua não valendo mais um serviço (ADR 0008).

## Consequências

- Perder um pod da aplicação, ou drenar o nó dele, não gera erro para o cliente.
- Perder um nó do RabbitMQ não para as entregas. Perder dois para as filas até um voltar; a API continua aceitando, e os eventos esperam na outbox.
- Perder uma réplica do Postgres não gera erro. **Perder o primário gera, por alguns segundos:** a API recusa eventos até a réplica assumir, e o cliente reenvia. Quando ele some sem avisar, a réplica ainda espera 15 s antes de assumir, para ter certeza de que o primário antigo não está vivo.
- **Perder duas instâncias do Postgres para as escritas,** mesmo com uma no ar. Perder o primário de novo logo depois de uma troca, antes de as réplicas o alcançarem, também: o operador espera em vez de arriscar.
- Cada commit espera por uma segunda gravação em disco, em outro nó.
- **O teste cobre saídas ordenadas.** Um nó que morre sem aviso ainda recebe pedidos até o Kubernetes notar, em cerca de 40 s, e as réplicas dele só são recriadas depois de 5 minutos. A outra atende enquanto isso, mas parte dos pedidos pode falhar. Se for o nó do primário do Postgres, a troca só começa depois desse aviso, que a documentação do CloudNativePG estima em 40 a 55 s, e soma os 15 s de espera: cerca de um minuto sem aceitar eventos. Esse caso não foi testado.
- O Traefik, a observabilidade e o armazenamento do backup continuam com uma réplica.
- Os três nós são contêineres na mesma máquina: isso prova a troca entre nós, não a queda da máquina.
- **Um cluster criado antes da etapa 3 precisa ser recriado** (`pnpm k8s:down` e `pnpm k8s:up`), o que apaga os dados dele. O Kubernetes não deixa mudar esses campos do StatefulSet do RabbitMQ, as filas antigas pertencem a um nome de nó que deixou de existir, e o Postgres novo nasceria vazio. O `pnpm k8s:up` confere isso e para antes de mudar qualquer coisa. O Argo CD não confere: num cluster antigo, a sincronização falha.
- Três nós do RabbitMQ gastam cerca de 400 MB parados, contra 130 MB de um. O Postgres passa de um pod para três, cada um com limite de 512 MB, mais os dois do operador.
- **O operador é mais uma peça para atualizar,** e cada versão dele vale por menos de um ano. A 1.31 atende o Kubernetes 1.35 e o Postgres 17 daqui.
