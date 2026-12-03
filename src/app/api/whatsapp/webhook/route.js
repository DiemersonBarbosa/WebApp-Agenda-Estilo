import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const WHATSAPP_API_URL =
  process.env.WHATSAPP_API_URL || 'http://localhost:8080/api/barbearia/send-message';
const WHATSAPP_API_TOKEN =
  process.env.WHATSAPP_API_TOKEN || '9916131399Di@11081996Pa@';

function extrairTelefone(payload) {
  const bruto =
    payload?.phone ||
    payload?.from ||
    payload?.sender ||
    payload?.chatId ||
    payload?.data?.phone ||
    payload?.data?.from ||
    payload?.data?.sender ||
    payload?.data?.chatId ||
    '';

  return String(bruto)
    .replace(/@s\.whatsapp\.net|@c\.us|@lid/gi, '')
    .replace(/\D/g, '');
}

function extrairTextoMensagem(payload) {
  const bruto =
    payload?.message ??
    payload?.text ??
    payload?.body ??
    payload?.content ??
    payload?.data?.message ??
    payload?.data?.text ??
    payload?.data?.body ??
    payload?.data?.content ??
    '';

  if (typeof bruto === 'string') return bruto.trim();
  if (typeof bruto === 'object' && bruto !== null) {
    return String(
      bruto.conversation ||
        bruto.text ||
        bruto.body ||
        bruto.selectedButtonId ||
        bruto.selectedDisplayText ||
        ''
    ).trim();
  }
  return String(bruto || '').trim();
}

function gerarVariacoesTelefone(digitos) {
  if (!digitos) return [];
  const set = new Set([digitos]);

  // Se vier sem DDI 55 (ex.: 42999999999 ou 4299999999)
  if (!digitos.startsWith('55') && (digitos.length === 10 || digitos.length === 11)) {
    set.add(`55${digitos}`);
  }

  // Se vier com DDI 55, adiciona versão sem 55 também
  if (digitos.startsWith('55') && digitos.length >= 12) {
    set.add(digitos.slice(2));
  }

  return Array.from(set);
}

async function enviarRespostaWhatsapp(phone, message) {
  if (!phone || !message) return;

  try {
    await fetch(WHATSAPP_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${WHATSAPP_API_TOKEN}`,
      },
      body: JSON.stringify({ phone, message }),
    });
  } catch (err) {
    console.error('Erro ao enviar resposta automática no WhatsApp:', err);
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    console.log('Webhook WhatsApp recebido:', JSON.stringify(body, null, 2));

    // Ignora mensagens enviadas pelo próprio bot/estabelecimento se vier flag
    if (body?.fromMe === true || body?.data?.fromMe === true) {
      return NextResponse.json({ ignored: true, reason: 'fromMe' }, { status: 200 });
    }

    const telefoneBruto = extrairTelefone(body);
    const textoResposta = extrairTextoMensagem(body);

    if (!telefoneBruto || !textoResposta) {
      return NextResponse.json(
        { received: true, ignored: true, reason: 'missing_phone_or_text' },
        { status: 200 }
      );
    }

    const opcao = textoResposta.trim().charAt(0);
    if (!['1', '2', '3'].includes(opcao)) {
      return NextResponse.json(
        { received: true, ignored: true, reason: 'not_an_option', texto: textoResposta },
        { status: 200 }
      );
    }

    const variacoesTel = gerarVariacoesTelefone(telefoneBruto);

    // Busca clientes correspondentes ao telefone
    const { data: clientesEncontrados, error: errCli } = await supabaseAdmin
      .from('clientes')
      .select('id, nome, telefone, barbearia_id')
      .limit(50);

    if (errCli) throw errCli;

    const clientesMatch = (clientesEncontrados || []).filter((c) => {
      const telCli = String(c.telefone || '').replace(/\D/g, '');
      if (!telCli) return false;
      const varCli = gerarVariacoesTelefone(telCli);
      return variacoesTel.some((v) => varCli.includes(v));
    });

    if (clientesMatch.length === 0) {
      console.log('Nenhum cliente encontrado para o telefone:', telefoneBruto);
      return NextResponse.json(
        { received: true, matched: false, telefone: telefoneBruto },
        { status: 200 }
      );
    }

    const clienteIds = clientesMatch.map((c) => c.id);

    // Busca o próximo/último agendamento ativo desse cliente
    const { data: agendamentos, error: errAg } = await supabaseAdmin
      .from('agendamentos')
      .select('id, barbearia_id, cliente_id, data_hora, status, confirmacao_presenca')
      .in('cliente_id', clienteIds)
      .neq('status', 'cancelado')
      .neq('status', 'concluido')
      .order('data_hora', { ascending: true })
      .limit(5);

    if (errAg) throw errAg;

    const agendamentoAlvo = (agendamentos || [])[0];
    if (!agendamentoAlvo) {
      return NextResponse.json(
        { received: true, matched: true, agendamento: null },
        { status: 200 }
      );
    }

    // Busca dados da barbearia para montar link/nome
    const { data: barbearia } = await supabaseAdmin
      .from('barbearias')
      .select('id, nome, slug')
      .eq('id', agendamentoAlvo.barbearia_id)
      .single();

    const agoraIso = new Date().toISOString();
    const baseUrl =
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.NEXT_PUBLIC_SITE_URL ||
      'https://agendaestilo.com.br';
    const linkReagendar = `${baseUrl}/agendar/${barbearia?.slug || ''}`;

    if (opcao === '1') {
      const { error: errUpd } = await supabaseAdmin
        .from('agendamentos')
        .update({
          confirmacao_presenca: 'confirmado',
          confirmacao_presenca_em: agoraIso,
        })
        .eq('id', agendamentoAlvo.id);

      if (errUpd) throw errUpd;

      await enviarRespostaWhatsapp(
        telefoneBruto,
        `Presença confirmada na *${barbearia?.nome || 'barbearia'}*! Te aguardamos no horário marcado.`
      );

      return NextResponse.json({ ok: true, acao: 'confirmado', id: agendamentoAlvo.id });
    }

    if (opcao === '2') {
      const { error: errUpd } = await supabaseAdmin
        .from('agendamentos')
        .update({
          confirmacao_presenca: 'alterar_solicitado',
          confirmacao_presenca_em: agoraIso,
        })
        .eq('id', agendamentoAlvo.id);

      if (errUpd) throw errUpd;

      await enviarRespostaWhatsapp(
        telefoneBruto,
        `Sem problemas! Para escolher uma nova data ou horário na *${barbearia?.nome || 'barbearia'}*, acesse:\n${linkReagendar}`
      );

      return NextResponse.json({
        ok: true,
        acao: 'alterar_solicitado',
        id: agendamentoAlvo.id,
      });
    }

    if (opcao === '3') {
      const { error: errUpd } = await supabaseAdmin
        .from('agendamentos')
        .update({
          status: 'cancelado',
          confirmacao_presenca: 'cancelado',
          confirmacao_presenca_em: agoraIso,
        })
        .eq('id', agendamentoAlvo.id);

      if (errUpd) throw errUpd;

      await enviarRespostaWhatsapp(
        telefoneBruto,
        `Seu agendamento na *${barbearia?.nome || 'barbearia'}* foi cancelado e o horário já foi liberado.`
      );

      return NextResponse.json({ ok: true, acao: 'cancelado', id: agendamentoAlvo.id });
    }

    return NextResponse.json({ received: true }, { status: 200 });
  } catch (error) {
    console.error('Erro no webhook do WhatsApp:', error);
    return NextResponse.json(
      { success: false, error: error.message || 'Erro interno no webhook' },
      { status: 500 }
    );
  }
}
