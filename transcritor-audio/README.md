# Transcritor de áudios do WhatsApp

Cloudflare Worker que transcreve e resume os áudios recebidos no privado pela
instância **bot-vendas** da Evolution API e responde na mesma conversa, citando o áudio.

## Como funciona

1. A Evolution chama `POST /hook/<HOOK_TOKEN>` a cada mensagem (evento `MESSAGES_UPSERT`,
   com base64 ligado).
2. O Worker filtra: só áudio, só conversa privada (`@s.whatsapp.net` ou `@lid`), só
   mensagem recebida (ignora as enviadas pelo próprio número) e só áudio com **mais de 15
   segundos**. Áudios repetidos são respondidos uma vez só.
3. Transcreve com o Whisper do Workers AI (`@cf/openai/whisper-large-v3-turbo`, em português)
   e gera resumo e palavras-chave com `@cf/meta/llama-3.3-70b-instruct-fp8-fast`.
4. Responde na conversa do contato:

   ```
   🎙️ *Transcrição do áudio* (25s)

   *Resumo:*
   ...

   *Palavras-chave:* ...

   *Transcrição completa:*
   ...
   ```

   O resumo é neutro e em terceira pessoa, porque quem gravou o áudio também lê.

## Vigia da conexão

A cada 15 minutos (cron do Worker):

- se a instância não estiver `open`, tenta reconectar;
- se estiver `open` mas sem nenhum evento há mais de 2 horas entre 8:00 e 20:00 (Cuiabá),
  trata como conexão travada e reinicia a instância;
- no máximo um reinício a cada 2 horas;
- quando a recuperação dá certo, avisa no "você mesmo" do `OWNER_NUMBER`. O último
  incidente fica no KV `STATE`, chave `ultimo_incidente`.

Se a instância for desconectada do celular, o vigia não resolve: é preciso ler o QR code de
novo no painel da Evolution.

## Ajustes rápidos (no topo do `worker.js`)

| Constante | Padrão | O que faz |
|---|---|---|
| `MIN_SECONDS` | `15` | duração mínima do áudio |
| `ONLY_IN_WINDOW` | `false` | `true` limita a dias úteis das 7:00 às 20:00 |
| `SILENCE_MIN` | `120` | minutos sem eventos para considerar a conexão travada |

## Publicar

```bash
npx wrangler deploy
```

Segredos: `EVOLUTION_APIKEY` (API key da Evolution) e `HOOK_TOKEN` (senha que vai na URL do
webhook). Webhook na Evolution: `POST /webhook/set/bot-vendas` com
`{"webhook":{"enabled":true,"url":"https://transcritor-audio.ramses-79e.workers.dev/hook/<HOOK_TOKEN>","byEvents":false,"base64":true,"events":["MESSAGES_UPSERT"]}}`.

Para desligar tudo, desative o webhook da bot-vendas no painel da Evolution.
