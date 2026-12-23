# Antigravity no Pi via ACP oficial

## Instalação e login

1. Instale o CLI oficial do [Google Antigravity](https://antigravity.google/) para seu sistema. Confira `command -v agy` (PowerShell: `Get-Command agy`) no ambiente que inicia o Pi. Use um `PATH` confiável, sem wrappers nem diretórios de projeto. A extensão não autentica a origem do executável.
2. Se já usava `pi-antigravity@0.16.0`, remova o pacote de terceiros pelo gerenciador do Pi antes de usar a integração. Verifique também instalações por projeto. Não use `/login antigravity`: OAuth de terceiros traz [risco de suspensão](https://antigravity.google/terms). A atualização não desinstala cópias externas nem revoga autorizações anteriores. Revise concessões antigas com o administrador da conta.
3. Abra `agy` diretamente no terminal e siga o fluxo de login do próprio CLI, com a conta autorizada pela empresa. Não copie tokens nem configure uma chave Google no Pi.
4. Os instaladores incluem `extensions/agy.ts`. Para instalar só a extensão, copie o arquivo para `~/.pi/agent/extensions/` e abra uma nova sessão do Pi. O CLI precisa suportar ACP v1, `--sandbox` e `--process-per-session`.

## Uso

Execute `/antigravity <tarefa>` (ou `/antigravity` para digitar a tarefa) e confira o workspace antes de confirmar. O Pi abre uma sessão nova no CLI oficial, exibe o progresso e mostra o resultado e as alterações comunicadas pelo agente. Use Esc para cancelar a tarefa. A seleção de modelo fica com a configuração oficial do `agy`; a integração não é um provider em `/model`.

- O Antigravity conduz a tarefa com as ferramentas dele. O Pi não converte chamadas ACP em ferramentas próprias, não envia o histórico do Pi e não lê tokens OAuth.
- Pedidos ACP com detalhes inspecionáveis exigem aprovação explícita para aquela execução. Sem aprovação permanente. Regras preexistentes do CLI continuam aplicáveis: ações já permitidas por elas podem não pedir confirmação. Confie no workspace e revise seus hooks e os hooks globais antes de rodar.
- Use uma conta individual aprovada pela empresa. Envie só tarefas e dados permitidos pela organização. As respostas exibidas ficam na sessão do Pi, mas a extensão as exclui do contexto enviado aos modelos do Pi.
- Prazo de 5 min para a tarefa; até 64 KiB de resposta e 64 KiB de alterações. Cancelar não desfaz alterações já executadas. Se o sandbox não estiver disponível, não remova a flag como fallback.

## Rede e diagnóstico

Libere HTTPS de saída do processo `agy` para **`www.googleapis.com:443`** e **`daily-cloudcode-pa.googleapis.com:443`**. Em proxy restrito, o bloqueio de um deles pode resultar em **403**. Verifique política de saída, certificados, `HTTPS_PROXY` e `NO_PROXY` no ambiente do Pi. O login no navegador pode exigir outros destinos do Google. Se o erro persistir, confirme conta, plano e modelo no próprio `agy`; não tente reutilizar credenciais.

## Teste sem conta (Linux/macOS)

```sh
PI_SDK_ROOT="$(npm root -g)/@earendil-works/pi-coding-agent" node extensions/test/agy.smoke.mjs
```

O teste usa o SDK instalado, um diretório temporário próprio e um `PATH` contendo apenas o servidor falso. Não comprova acesso ao serviço real.
