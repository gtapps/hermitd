// A complete European Portuguese state/messages.json, as a language-set skill
// would write it, for tests that check a translated install end to end.

import fs from 'node:fs';
import path from 'node:path';
import { EN, enHash, buildMessages, messagesPath, type MessageKey } from '../../scripts/lib/messages';

const PT_TEXT: Record<MessageKey, string> = {
  task_report_truncated: 'O resto deste relatório está na tarefa.',
  transcript_echo: '🎙️ "{text}"',
  dream_flagged: 'A arrumação noturna da memória falhou uma verificação de segurança. As alterações mantêm-se; diga "desfaz o sonho" para as reverter.',
  dream_behind: 'A arrumação noturna da memória está mais de uma semana atrasada. Para recuperar, peça ao agente para aumentar o orçamento noturno do sonho (`knowledge.dream_max_budget_usd`).',
  pause_reason_budget: 'um limite de orçamento',
  pause_reason_watchdog: 'o watchdog',
  pause_reason_request: 'o seu pedido',
  status_paused_until_resume: 'Em pausa ({label}) até que a retome.',
  status_paused_until_date: 'Em pausa ({label}) até {boundary}.',
  status_working_on: 'A trabalhar em {task} (aberta {age}).',
  status_working: 'A trabalhar.',
  status_idle: 'Parado.',
  status_decisions_count: '{n} à espera de {decider}.',
  status_next_routine: 'Próxima rotina: {hh}:{mm} ({id}).',
  status_all_quiet: 'Tudo calmo — nada em curso, nada à espera.',
  status_waiting_header: 'À sua espera:',
  status_waiting_confirm: '{task}: pronto para revisão ({age})',
  status_waiting_answer: '{task}: responda à pergunta ({age})',
  status_waiting_more: '+{n} mais',
  scheduled_empty: 'Nada agendado nesta conversa.',
  scheduled_count: 'Agendado nesta conversa: {n}.',
  scheduled_routine: '• {id}: {schedule} ({timezone}); {state}',
  scheduled_watch: '• {id}: {description}; a cada {every}; {state}; verificação: {check}',
  scheduled_stream: '• {id}: {description}; {state}; comando: {check}',
  scheduled_on: 'ativo',
  scheduled_off: 'inativo',
  scheduled_pending: 'à espera do sim de um administrador',
  spend_label_daily: 'Hoje',
  spend_label_weekly: 'Esta semana',
  spend_label_monthly: 'Este mês',
  spend_cap_status: '{label}: {spend} de um limite de {cap}.',
  budget_period_daily: 'de hoje',
  budget_period_weekly: 'desta semana',
  budget_period_monthly: 'deste mês',
  budget_clause: 'o gasto {period} é de ${spend} do seu limite de ${cap} ({pct}%)',
  budget_cap_reached_prefix: 'Limite de orçamento atingido — ',
  budget_also_approaching: '. Também perto do limite: ',
  budget_paused_until_suffix: '. Fiz uma pausa até {boundary}',
  budget_heads_up_prefix: 'Atenção — ',
  budget_client_paused: 'Fiz uma pausa no trabalho até {boundary} para respeitar o plano definido. Retomo nessa altura.',
  deny_base: 'Negado em modo automático: {tool}',
  deny_suppressed: ' (+{count} nos 30 min anteriores)',
  deny_tail: '. A sessão continua; o agente vai tentar outra via. Se foi intencional, diga-o ao agente na conversa.',
  mint_ack_prompt:
    'O início de sessão Claude do seu agente expirou e ele não pode trabalhar até ser renovado. ' +
    "Responda '{keyword}' na conversa onde normalmente fala comigo e envio-lhe um link de início de sessão de utilização única.",
  mint_open_link: 'Abra este link para iniciar sessão e envie-me o código que ele lhe der:\n{url}',
  mint_failed: 'Esse início de sessão não foi concluído. Nada mudou — podemos tentar de novo quando quiser.',
  mint_signed_in: 'Sessão renovada. Não precisa de fazer mais nada — a próxima renovação será {date} e eu aviso-o nessa altura.',
  mint_signed_in_undated: 'Sessão renovada. Não precisa de fazer mais nada — eu aviso-o quando a próxima renovação for necessária.',
  mint_date_unknown: 'daqui a cerca de um ano',
  watchdog_restart_resumed: 'A tentar reiniciar o seu agente às {time}: {cause}. A conversa é retomada sempre que possível, mas o trabalho em curso desde o último registo pode não ter sido mantido, por isso o agente volta a verificar o seu trabalho antes de continuar.',
  watchdog_restart_fresh: 'A tentar reiniciar o seu agente às {time}: {cause}. Começa uma conversa nova, por isso o trabalho em curso desde o último registo perde-se e o agente retoma a partir do trabalho guardado.',
  watchdog_cause_not_running: 'não estava a correr',
  watchdog_cause_frozen: 'tinha bloqueado',
  watchdog_cause_upgrade: 'precisa de concluir uma atualização',
  watchdog_cause_rules: 'as regras de aprovação mudaram',
  watchdog_cause_requested: 'foi pedido um reinício',
  watchdog_wedge: 'O seu agente não responde há algum tempo — estou a verificá-lo agora ({time}). Se tiver de ser reiniciado, o trabalho em curso pode perder-se.',
  watchdog_wedge_recovered: 'O seu agente já está a responder, não precisa de fazer nada ({time}).',
  watchdog_paused_until_resume: 'O seu agente está em pausa ({label}) até que a retome.',
  watchdog_paused_until_date: 'O seu agente está em pausa ({label}) até {boundary}.',
  watchdog_stall_question: 'O seu agente está à espera de uma pergunta que não pode fazer pelo chat — abra o terminal ou a app Claude para responder ({time}).',
  watchdog_stall_permission: 'O agente pediu autorização para continuar e está à espera de resposta ({time}). Retoma onde parou assim que alguém aprovar.',
  prompt_waiting_terminal: 'O agente está à espera de um pedido de permissão que o chat não consegue responder. Responda no terminal do agente ou na app Claude, onde o botão de parar também o termina.',
  cwd_drift: 'A pasta de trabalho do agente mudou de {root} para {cwd}, por isso as tarefas que corre a partir da sua própria pasta podem ficar bloqueadas. Peça-lhe para sair dessa worktree mantendo o trabalho, ou para voltar a {root}.',
  cancel_done: 'Cancelado. O agente parou o que estava a fazer e não vai retomar a não ser que peça.',
  cancel_idle: 'Nada estava a correr, por isso não havia nada para cancelar.',
  cancel_failed: 'O cancelamento não passou. Tente de novo, ou use o botão de parar na app Claude.',
  watchdog_restart_dropped: 'O seu agente não foi reiniciado ({time}): esteve ocupado, ou a atualização não terminou, durante demasiado tempo. Escreva {command} quando estiver parado para o reiniciar.',
  watchdog_upgrade_restart_ineffective: 'O seu agente reiniciou para concluir uma atualização, mas continua a arrancar na versão antiga ({time}). Não volta a reiniciar por isto e continua a trabalhar como está. Para concluir a atualização, execute {command} no computador onde o agente corre.',
  watchdog_session_wedged: 'O seu agente deixou de executar o trabalho agendado — algo no ecrã está a bloqueá-lo. Abra o terminal ou a app Claude e resolva o que está à espera ({time}).',
  watchdog_orphan: 'A sessão do seu agente terminou mas pode haver um processo ainda a correr ({time}). Se continuar a responder, pare-o no terminal: corra {command} e faça kill desse PID.',
  watchdog_lapsed_login: 'A sua sessão Claude expirou, por isso o seu agente não consegue trabalhar até voltar a autenticar-se ({time}). {fix}',
  watchdog_lapsed_login_fix_docker: 'Isto tem de ser feito na máquina onde ele corre: {login} e depois {restart}.',
  watchdog_lapsed_login_fix_host: 'Isto tem de ser feito na máquina onde ele corre: corra {claude} na pasta do projeto, escreva {login} e reinicie-o com {stop} e {start}.',
  watchdog_env_auth_failure: 'A credencial de API do seu agente está a ser rejeitada, por isso não consegue trabalhar até essa chave voltar a ser válida ({time}). Não é uma autenticação que possa renovar pelo chat — verifique a chave onde a definiu: pode ter sido revogada ou rodada, ou a conta pode estar sem crédito. Deixei a sessão como está em vez de a reiniciar, porque um reinício perderia a chave por completo.',
  watchdog_usage_limit: 'O seu agente atingiu o limite de utilização da Claude por agora ({time}). Vai retomar sozinho às {reset}.',
  watchdog_usage_limit_no_reset: 'O seu agente atingiu o limite de utilização da Claude por agora ({time}). Vai retomar sozinho quando o limite renovar.',
  watchdog_api_unavailable: 'O seu agente está afetado por uma interrupção temporária do serviço da Claude ({time}). Vai retomar sozinho. {url}',
  docker_approval_pending: 'Uma alteração ao modo como o seu agente corre no Docker aguarda a sua aprovação e não foi aplicada. Execute {approve} num terminal na máquina onde o agente corre.',
  shutdown_in_progress: 'A desligar — volto assim que o reinício terminar.',
  elicitation_background_input: 'O servidor MCP {server} pediu dados para uma tarefa em segundo plano: "{message}". Reinicie a tarefa para continuar.',
  elicitation_sign_in: 'O servidor MCP {server} pede início de sessão em {host}: "{message}"\n{url}\nResponda aqui depois de iniciar sessão.',
  elicitation_link_omitted: '[ligação de início de sessão omitida]',
  owned_chat_thread_unreachable: '(o tópico original já não está acessível)',
  owned_chat_unreachable: '{owner} não consegue publicar no seu chat, por isso as mensagens vêm para aqui.',
  owned_chat_unreachable_task: 'Uma tarefa não consegue publicar no seu chat, por isso as mensagens vêm para aqui.',
  routine_held: '{routine} está em espera: {why} Volta a correr sozinha quando isso estiver resolvido.',
  routine_held_generic: 'a verificação encontrou algo que precisa de ser resolvido primeiro.',
  routine_held_script_blocked: 'o script de verificação {path} mudou e a revisão não aprovou a nova versão. Peça ao agente para repor a última versão aprovada, ou para aprovar esta, o que pede autorização ao operador.',
  routine_held_script_unreviewed: 'o script de verificação {path} mudou e não foi revisto. Uma revisão é tentada de novo dentro de uma hora enquanto as revisões estiverem ativas. Peça ao agente para repor a última versão aprovada, ou para aprovar esta, o que pede ao operador.',
  script_reviewed: 'O script {path} mudou. Uma revisão considerou-o seguro, por isso o agente passa a usar a nova versão. Para desfazer, peça ao agente para o repor.',
  send_script_blocked: 'O script {path} mudou e a revisão não o aprovou, por isso o agente continua a enviar mensagens com a última versão aprovada. Peça ao agente para repor o ficheiro, ou para aprovar a nova versão, o que pede autorização ao operador.',
  chat_command_checking: '!{name} mudou desde a última verificação, por isso está a ser verificado antes de correr. A resposta segue aqui.',
  chat_command_blocked: '!{name} mudou e a verificação não o aprovou, por isso não corre. Peça ao agente para repor a última versão aprovada.',
  chat_command_unreviewed: '!{name} mudou e não pôde ser verificado, por isso não corre agora. Tente mais tarde, ou peça ao agente para repor a última versão aprovada.',
  mod_reviewed: 'O mod {name} mudou. Uma revisão considerou-o seguro, por isso o agente passa a carregar a nova versão. Para desfazer, peça ao agente para o repor.',
  mod_blocked: 'O mod {name} mudou e a revisão não o aprovou, por isso fica desligado. Peça ao agente para repor a última versão aprovada, ou para instalar de novo a nova versão, que é verificada ao ser guardada.',
  mod_unreviewed: 'O mod {name} mudou e não pôde ser revisto, por isso fica desligado. Uma revisão é tentada de novo num recarregamento de plugins posterior enquanto as revisões estiverem ativas. Peça ao agente para repor a última versão aprovada, ou para instalar de novo a nova versão, que é verificada ao ser guardada.',
  send_script_unreviewed: 'O script {path} mudou e não pôde ser revisto, por isso o agente continua a enviar mensagens com a última versão aprovada. Uma revisão é tentada de novo dentro de uma hora enquanto as revisões estiverem ativas. Peça ao agente para repor o ficheiro, ou para aprovar a nova versão, o que pede ao operador.',
};

/** The file a language-set skill writes for `language: "pt"`. */
export function ptMessagesFile(language = 'pt') {
  return {
    language,
    locale: 'pt-PT',
    strings: Object.fromEntries((Object.keys(EN) as MessageKey[]).map((k) => [k, { text: PT_TEXT[k], en_hash: enHash(k) }])),
    overrides: {},
  };
}

export const PT = buildMessages(ptMessagesFile(), 'pt');

/** Writes the Portuguese messages file into a hermit dir (`.hermit`). */
export function writePtMessages(hermitDir: string, language = 'pt'): void {
  fs.mkdirSync(path.dirname(messagesPath(hermitDir)), { recursive: true });
  fs.writeFileSync(messagesPath(hermitDir), JSON.stringify(ptMessagesFile(language), null, 2));
}
