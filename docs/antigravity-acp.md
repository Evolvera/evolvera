# Antigravity no Pi via ACP oficial

## Instalação e login

1. Instale o CLI oficial do [Google Antigravity](https://antigravity.google/) para seu sistema. Confira `command -v agy` (PowerShell: `Get-Command agy`) no ambiente que inicia o Pi. Use um `PATH` confiável, sem wrappers nem diretórios de projeto. A extensão não autentica a origem do executável.
2. Se já usava `pi-antigravity@0.16.0`, remova o pacote de terceiros pelo gerenciador do Pi antes de usar a integração. Verifique também instalações por projeto. Não use `/login antigravity`: OAuth de terceiros traz [risco de suspensão](https://antigravity.google/terms). A atualização não desinstala cópias externas nem revoga autorizações anteriores. Revise concessões antigas com o administrador da conta.
3. Abra `agy` diretamente no terminal e siga o fluxo de login do próprio CLI, com a conta autorizada pela empresa. Não copie tokens nem configure uma chave Google no Pi.
4. Os instaladores do repositório incluem `extensions/agy.ts`. Para instalar apenas a extensão, copie esse arquivo para `~/.pi/agent/extensions/` e use `/reload` no Pi. O CLI precisa suportar ACP v1, `--settings` com JSON, `--agent` e `--include-default-customizations=false`.

## Uso

Execute `/agy-models` para consultar os modelos do catálogo local oferecidos pelo CLI, sem enviar a conversa. Escolha um dos IDs retornados, por exemplo `/model agy/gemini-4-carbon`. O seletor do Pi mostra candidatos locais, não direitos de acesso. Cada turno confirma o ID em `configOptions`; se necessário usa `session/set_config_option`. Não há troca silenciosa de modelo. Cancele pelo Pi para interromper o turno.

## Dados, ferramentas e limites

- O provedor `agy` usa exclusivamente JSON-RPC por stdin/stdout de `agy --settings <JSON> acp ...`. A chave fictícia e `acp://agy` são metadados de registro do SDK, não credenciais nem um endpoint HTTP. Não há login OAuth no provedor, cliente HTTP alternativo ou leitura de tokens. Isso não bloqueia outros programas ou extensões instalados separadamente.
- Cada turno cria um processo e uma pasta temporária sem o projeto. O CLI recebe instruções, histórico, resultados de ferramentas, catálogo de ferramentas e imagens compatíveis. Só envie dados permitidos pela empresa. Limpar a pasta não apaga o estado gerido pelo CLI.
- O perfil não habilita ferramentas nativas nem MCP. Pedidos de permissão são negados e encerram o turno. Uma solicitação de ferramenta por vez é convertida em `toolCall` do Pi e passa pelo fluxo normal de validação e aprovação. Requer ferramentas habilitadas no Pi. O isolamento não é um sandbox do sistema operacional.
- Prazos: 20 s por etapa de inicialização/configuração, 5 min para o prompt e 2 s para fechar uma sessão compatível. `max_tokens` é erro, não conclusão. Limite local de 1 MiB para o prompt serializado incluindo reserva de 64 KiB de saída. Janela e tokens anunciados no Pi são valores locais; uso e custo zerados significam ausência de medição, não gratuidade.

## Rede e diagnóstico

Libere HTTPS de saída do processo `agy` para **`www.googleapis.com:443`** e **`daily-cloudcode-pa.googleapis.com:443`**. Em proxy restrito, o bloqueio de um deles pode resultar em **403**. Verifique política de saída, certificados, `HTTPS_PROXY` e `NO_PROXY` no ambiente do Pi. O login no navegador pode exigir outros destinos do Google. Se o erro persistir, confirme conta, plano e modelo no próprio `agy`; não tente reutilizar credenciais.

## Teste sem conta (Linux/macOS)

```sh
PI_SDK_ROOT="$(npm root -g)/@earendil-works/pi-coding-agent" node extensions/test/agy.smoke.mjs
```

O teste usa o SDK instalado, um diretório temporário próprio e um `PATH` contendo apenas o servidor falso. Não comprova acesso ao serviço real.
