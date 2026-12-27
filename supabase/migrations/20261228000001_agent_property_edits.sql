-- Family Trust Portal: property edits, reminders and feedback, by a person or
-- their agent (PRD 43 s2b)
--
-- 1. An agent can add to one section of a property's how-to or house rules, or
--    replace the text of one named section. It can't replace or clear a field.
-- 2. Adding or updating a contact, adding a reminder and sending feedback have
--    one set of rules, here, for the site and for agents.
-- 3. Agents do all of it in two steps, on the pattern of agent_booking()
--    (20261227000001): preview, confirmation, then the change, its history
--    entry and its log row in one transaction.
-- 4. An agent's token (one carrying `client_id`) writes to these tables only
--    through agent_change(). Browser sessions are unaffected.
--
-- The app that was live before this migration keeps working after it; the app
-- that follows needs it, so apply it ahead of the deploy.
-- Verification: supabase/tests/prd43-s2b.sql

set search_path = public, extensions;

create or replace function public.is_agent_write_tool(p_tool text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_tool in (
    'request_booking', 'cancel_my_booking', 'approve_booking', 'decline_booking',
    'add_property_how_to', 'update_property_how_to',
    'add_property_contact', 'update_property_contact',
    'add_reminder', 'submit_feedback'
  );
$$;

-- ============================================================================
-- 1. Sections of a Markdown document
--    A section is a heading and the text under it, up to the next heading of
--    any size. Headings are found the way the page finds them (CommonMark):
--    `## Trash`, or a line of text underlined with === or ---. A # inside a code
--    block, a comment, a list item or a quote isn't one.
--    supabase/tests/prd43-s2b-headings.mjs compares this with the page's parser.
-- ============================================================================

-- Tabs to spaces, to the next multiple of four, for looking at a line's shape.
-- Only the start of a line matters for that.
create or replace function public.md_expand_tabs(p_line text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_at integer;
begin
  loop
    v_at := strpos(p_line, E'\t');
    exit when v_at = 0 or v_at > 100;
    p_line := overlay(p_line placing repeat(' ', 4 - (v_at - 1) % 4) from v_at for 1);
  end loop;
  return p_line;
end;
$$;
revoke all on function public.md_expand_tabs(text) from public, anon, authenticated;

-- How many cells a table row has.
create or replace function public.md_cells(p_line text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select 1 + regexp_count(regexp_replace(replace(p_line, '\|', ''), '^ *[|]|[|] *$', '', 'g'), '[|]');
$$;
revoke all on function public.md_cells(text) from public, anon, authenticated;

-- One row per heading, in order. Offsets count characters from 0.
--   starts    where the heading's first line starts
--   head_end  the end of the heading, before its line break
create or replace function public.md_headings(p_doc text)
returns table (n integer, title text, level integer, starts integer, head_end integer)
language plpgsql
immutable
set search_path = ''
as $$
declare
  c_heading constant text := '^ {0,3}(#{1,6})( |$)';
  c_item constant text := '^( {0,3}([-+*]|[0-9]{1,9}[.)]))( +|$)';
  c_html constant text := '^ {0,3}</?(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)( |/?>|$)';
  c_tag constant text := '^ {0,3}(<[a-z][a-z0-9-]*( +[a-z_:][a-z0-9_.:-]*( *= *("[^"]*"|''[^'']*''|[^ "''=<>`]+))?)* */?>|</[a-z][a-z0-9-]* *>) *$';
  v_raw text;            -- the line as it is
  v_line text;           -- without its line break, tabs expanded
  v_at integer := 0;     -- where it starts
  v_end integer;         -- where it ends, before its line break
  v_indent integer;
  v_blank boolean;
  v_fence text;          -- inside a code block: the characters that opened it
  v_until text;          -- inside HTML: what ends it ('' is a blank line)
  v_item integer;        -- inside a list item: how far in its text is
  v_item_empty boolean := false;  -- nothing in it yet
  v_lazy boolean := false;  -- a list item's or quote's paragraph is still open
  v_code boolean := false;  -- the last text was an indented code block
  v_table boolean := false;
  v_para text;           -- the open paragraph's text so far
  v_para_at integer;
  v_last text;           -- and its last line
  v_after_code boolean;
  v_found boolean;
  m text[];
begin
  n := 0;
  foreach v_raw in array string_to_array(coalesce(p_doc, ''), E'\n') loop
    v_line := regexp_replace(v_raw, E'\r$', '');
    v_end := v_at + char_length(v_line);
    v_line := public.md_expand_tabs(v_line);
    v_blank := v_line ~ '^ *$';
    v_indent := char_length(v_line) - char_length(ltrim(v_line, ' '));
    v_found := false;
    v_after_code := v_code;
    v_code := false;

    <<line>>
    begin
      if v_fence is not null then
        if v_line ~ ('^ {0,3}[' || left(v_fence, 1) || ']{' || char_length(v_fence) || ',} *$') then
          v_fence := null;
        end if;
        exit line;
      end if;
      if v_until is not null then
        if (v_until = '' and v_blank) or (v_until <> '' and v_line ~* v_until) then
          v_until := null;
        end if;
        exit line;
      end if;
      if v_blank then
        v_para := null; v_lazy := false; v_table := false;
        v_code := v_after_code;
        if v_item_empty then
          v_item := null; v_item_empty := false;
        end if;
        exit line;
      end if;
      if v_item is not null and v_indent >= v_item then
        v_lazy := substr(v_line, v_item + 1) !~ '^ *(#{1,6} |```|~~~)';
        v_item_empty := false;
        exit line;
      end if;
      if v_indent >= 4 then
        -- More of an open paragraph, or an indented code block.
        if v_para is not null then
          v_para := v_para || ' ' || btrim(v_line);
          v_last := v_line;
        elsif not v_lazy then
          v_item := null;
          v_code := true;
        end if;
        exit line;
      end if;

      if v_para is not null and v_line ~ '^ {0,3}(=+|-+) *$' then
        n := n + 1; title := v_para; starts := v_para_at; head_end := v_end;
        level := case when v_line ~ '=' then 1 else 2 end;
        v_found := true;
      elsif v_line ~ c_heading then
        n := n + 1; starts := v_at; head_end := v_end;
        level := char_length((regexp_match(v_line, c_heading))[1]);
        title := btrim(regexp_replace(regexp_replace(v_line, '^ *#+', ''), ' #+ *$', ''));
        v_found := true;
      end if;
      if v_found then
        v_para := null; v_item := null; v_lazy := false; v_table := false;
        exit line;
      end if;

      m := regexp_match(v_line, '^ {0,3}(`{3,})[^`]*$');
      if m is null then
        m := regexp_match(v_line, '^ {0,3}(~{3,})');
      end if;
      if m is not null then
        v_fence := m[1];
        v_para := null; v_item := null; v_lazy := false; v_table := false;
        exit line;
      end if;

      if v_line ~ '^ {0,3}((\* *){3,}|(- *){3,}|(_ *){3,})$' then
        v_para := null; v_item := null; v_lazy := false; v_table := false;
        exit line;
      end if;

      if v_line ~ '^ {0,3}>' then
        v_para := null; v_item := null; v_table := false;
        v_lazy := v_line !~ '^ {0,3}> ?( *$|    | {0,3}(#{1,6} |```|~~~))';
        exit line;
      end if;

      m := regexp_match(v_line, c_item);
      if m is not null and ((v_para is null and not v_after_code)
           or (v_line ~ (c_item || ' *[^ ]') and (m[2] !~ '[0-9]' or m[2] ~ '^0*1[.)]$'))) then
        v_item := char_length(m[1]) + case when char_length(m[3]) between 1 and 4 then char_length(m[3]) else 1 end;
        v_item_empty := m[3] ~ '^ *$' and v_line ~ (c_item || '$');
        v_lazy := substr(v_line, v_item + 1) !~ '^( *$|    | *(#{1,6} |```|~~~))';
        v_para := null; v_table := false;
        exit line;
      end if;

      if v_line ~ '^ {0,3}<' then
        v_until := case
          when v_line ~* '^ {0,3}<(script|pre|style|textarea)( |>|$)' then '</(script|pre|style|textarea)>'
          when v_line ~ '^ {0,3}<!--' then '-->'
          when v_line ~ '^ {0,3}<\?' then '\?>'
          when v_line ~ '^ {0,3}<!\[CDATA\[' then '\]\]>'
          when v_line ~* '^ {0,3}<![a-z]' then '>'
          when v_line ~* c_html then ''
          when v_para is null and not v_lazy and v_line ~* c_tag then ''
        end;
        if v_until is not null then
          if v_until <> '' and v_line ~* v_until then
            v_until := null;
          end if;
          v_para := null; v_item := null; v_lazy := false; v_table := false;
          exit line;
        end if;
      end if;

      if v_table then
        exit line;
      end if;
      if v_para is not null then
        -- A table, if this line has a cell for each of the one above.
        if v_line ~ '[|]' and v_line ~ '^ *[|]?( *:?-+:? *[|])*( *:?-+:? *)?$'
           and public.md_cells(v_line) = public.md_cells(v_last) then
          v_para := null; v_table := true;
        else
          v_para := v_para || ' ' || btrim(v_line);
          v_last := v_line;
        end if;
        exit line;
      end if;
      if v_lazy then
        exit line;
      end if;
      v_item := null;
      if v_line ~ '^ {0,3}\[\^[^]]+\]:' then
        v_lazy := true;
      elsif v_line !~ '^ {0,3}\[[^]]+\]: *[^ ]' then
        v_para := btrim(v_line); v_last := v_line; v_para_at := v_at;
      end if;
    end;

    if v_found then
      return next;
    end if;
    v_at := v_at + char_length(v_raw) + 1;
  end loop;
end;
$$;
revoke all on function public.md_headings(text) from public, anon, authenticated;

-- The same, with where each section's own text is: without the blank lines
-- around it, and null if it has none.
create or replace function public.md_sections(p_doc text)
returns table (n integer, title text, level integer, starts integer, head_end integer, own_start integer, own_end integer)
language sql
immutable
set search_path = ''
as $$
  select h.n, h.title, h.level, h.starts, h.head_end,
         case when b.body ~ '[^[:space:]]' then
           h.head_end + char_length(substring(b.body from '^[[:space:]]*\n')) end,
         case when b.body ~ '[^[:space:]]' then
           h.head_end + char_length(b.body)
             - coalesce(char_length(substring(b.body from '(\r?\n[[:space:]]*)$')), 0) end
    from (
      select m.*, lead(m.starts, 1, char_length(p_doc)) over (order by m.n) as next_starts
        from public.md_headings(p_doc) m
    ) h
    cross join lateral (select substr(p_doc, h.head_end + 1, h.next_starts - h.head_end) as body) b;
$$;
revoke all on function public.md_sections(text) from public, anon, authenticated;

-- Section names match without regard to case, spacing, emphasis or a final colon.
create or replace function public.md_section_key(p_title text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(regexp_replace(lower(translate(p_title, '*_`', '')), '\s+', ' ', 'g'), ' :');
$$;
revoke all on function public.md_section_key(text) from public, anon, authenticated;

-- ============================================================================
-- 2. The rules
--    Internal, one function per kind of change. p_apply false says what would
--    happen and changes nothing. Each answers {ok: false, message, ...} or
--    {ok: true, ...}, with everything people wrote under `words`.
-- ============================================================================

-- What the site's forms do to a text field: trimmed, and null if that's empty.
create or replace function public.tidy_text(p_text text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(regexp_replace(p_text, '^\s+|\s+$', '', 'g'), '');
$$;
revoke all on function public.tidy_text(text) from public, anon, authenticated;

-- Who is asking, in the site's words, or null if they may.
create or replace function public.refuse_property_edit(p_message text default 'Not authorized.')
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when (select auth.uid()) is null or not public.is_active() then
      jsonb_build_object('ok', false, 'message', 'Not signed in')
    when public.is_guest() then
      jsonb_build_object('ok', false, 'message', p_message)
  end;
$$;
revoke all on function public.refuse_property_edit(text) from public, anon, authenticated;

create or replace function public.property_ref(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('id', p.id, 'slug', p.slug, 'name', p.name)
    from public.properties p where p.id = p_id;
$$;
revoke all on function public.property_ref(uuid) from public, anon, authenticated;

-- Add to a section of how_to or guidelines, or replace a section's own text.
-- Agents only: on the site a person edits the whole field in its form.
-- Everything outside the text put in or replaced stays as it was, byte for
-- byte, and still reads as it did: an edit that would change another heading is
-- refused.
create or replace function public.change_how_to(p_adding boolean, p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_property uuid := (p_args ->> 'property_id')::uuid;
  v_field text := p_args ->> 'field';
  v_name text := btrim(regexp_replace(regexp_replace(coalesce(p_args ->> 'section', ''), '\s+', ' ', 'g'), '^ ?#{1,6} ', ''));
  v_text text := regexp_replace(coalesce(p_args ->> 'text', ''), '\r\n?', E'\n', 'g');
  v_doc text;
  v_row record;
  v_sections jsonb;
  v_count integer;
  v_new boolean := false;
  v_level integer;
  v_title text;
  v_from integer;      -- what is replaced: from here
  v_to integer;        -- to here (nothing, when adding)
  v_put text;          -- the text as it will be saved
  v_insert text;       -- the same, with the blank lines it needs
  v_after text;
  v_result text;
  v_break text;
  v_shift integer;
  v_refused jsonb := public.refuse_property_edit();
begin
  if v_refused is not null then
    return v_refused;
  end if;
  if v_field is null or v_field not in ('how_to', 'guidelines') then
    raise exception 'unknown field' using errcode = '22023';
  end if;
  select case v_field when 'how_to' then p.how_to else p.guidelines end as doc into v_row
    from public.properties p where p.id = v_property for update;
  if not found then
    return jsonb_build_object('ok', false, 'message', 'Property not found.');
  end if;
  v_doc := coalesce(v_row.doc, '');

  -- Blank lines before and space after are layout, not text.
  v_text := regexp_replace(regexp_replace(v_text, '^([ \t]*\n)+', ''), '\s+$', '');
  if v_text = '' then
    return jsonb_build_object('ok', false, 'message', 'There''s no text to save. A section can''t be cleared here.');
  end if;
  if char_length(v_text) > 20000 then
    return jsonb_build_object('ok', false, 'message', 'That''s too long for one section. Keep it under 20,000 characters.');
  end if;
  if public.md_section_key(v_name) = '' or char_length(v_name) > 120 then
    return jsonb_build_object('ok', false, 'message', 'Give the section''s name, up to 120 characters.');
  end if;
  if not exists (select 1 from public.md_headings(v_text || E'\n\n# end') h where h.title = 'end') then
    return jsonb_build_object('ok', false, 'message',
      'That text opens a code block or a comment and never closes it, so it would run into the rest of the page. Close it and try again.');
  end if;

  select count(*), coalesce(jsonb_agg(s.title order by s.n), '[]') into v_count, v_sections
    from public.md_sections(v_doc) s;
  select count(*) into v_count
    from public.md_sections(v_doc) s where public.md_section_key(s.title) = public.md_section_key(v_name);
  if v_count > 1 then
    return jsonb_build_object('ok', false, 'sections', v_sections, 'message',
      'More than one section has that name, so it isn''t clear which one is meant. A person can edit it on the site.');
  end if;
  if v_count = 0 and not p_adding then
    return jsonb_build_object('ok', false, 'sections', v_sections, 'message',
      case when v_sections = '[]' then 'This text has no headings, so there''s no section to update. Add a new section instead.'
           else 'There''s no section by that name. These are the ones there.' end);
  end if;

  v_break := case when strpos(v_doc, E'\r\n') > 0 then E'\r\n' else E'\n' end;
  v_put := v_text;
  if v_count = 1 then
    select * into v_row from public.md_sections(v_doc) s
     where public.md_section_key(s.title) = public.md_section_key(v_name);
    v_title := v_row.title;
    v_level := v_row.level;
    if p_adding or v_row.own_start is null then
      v_from := coalesce(v_row.own_end, v_row.head_end);
      v_to := v_from;
    else
      v_from := v_row.own_start;
      v_to := v_row.own_end;
    end if;
    if p_adding and v_row.own_start is not null
       and strpos(replace(substr(v_doc, v_row.own_start + 1, v_row.own_end - v_row.own_start), E'\r\n', E'\n'), v_text) > 0 then
      return jsonb_build_object('ok', false, 'message', 'That section already says exactly that.');
    end if;
  else
    -- A new section, at the end, as big as the others. A single large heading
    -- at the top is the text's title, not one of its sections.
    v_new := true;
    v_title := v_name;
    select coalesce(min(h.level) filter (where not (h.n = 1 and coalesce(h.alone, false))), 2) into v_level
      from (select s.n, s.level, s.level < min(s.level) over (order by s.n rows between 1 following and unbounded following) as alone
              from public.md_headings(v_doc) s) h;
    v_from := char_length(v_doc);
    v_to := v_from;
    v_put := repeat('#', v_level) || ' ' || v_name || E'\n\n' || v_text;
  end if;
  v_put := replace(v_put, E'\n', v_break);

  -- A blank line on each side, where there isn't one.
  v_after := substr(v_doc, v_to + 1);
  v_insert := v_put;
  if v_from = v_to then
    if v_from > 0 then
      v_insert := case
        when left(v_doc, v_from) ~ '\n[ \t]*\r?\n$' then ''
        when left(v_doc, v_from) ~ '\n$' then v_break
        else v_break || v_break end || v_insert;
    end if;
    if v_after ~ '[^[:space:]]' and v_after !~ '^\r?\n[ \t]*\r?\n' then
      v_insert := v_insert || v_break;
    end if;
  end if;
  v_result := left(v_doc, v_from) || v_insert || v_after;
  if v_result = v_doc then
    return jsonb_build_object('ok', false, 'message', 'That section already says exactly that.');
  end if;

  -- Every heading outside still there and the same, and none inside that would
  -- end the section early.
  v_shift := char_length(v_result) - char_length(v_doc);
  if exists (
    select 1 from public.md_headings(v_result) h
     where h.starts >= v_from and h.starts < v_from + char_length(v_insert)
       and h.level <= v_level
       and not (v_new and h.level = v_level and h.title = v_name
                and h.n = (select count(*) + 1 from public.md_headings(v_doc)))
  ) then
    return jsonb_build_object('ok', false, 'message', case
      when v_level >= 6 then 'This section''s text can''t have headings of its own.'
      else format('Headings inside the text have to be smaller than the section''s own, so start them with %s. Leave out the section''s name: it''s there already.',
                  repeat('#', v_level + 1)) end);
  end if;
  if exists (
    (select h.starts + case when h.starts >= v_to then v_shift else 0 end, h.level, h.title
       from public.md_headings(v_doc) h)
    except
    (select h.starts, h.level, h.title from public.md_headings(v_result) h)
  ) or (v_new and not exists (
    select 1 from public.md_headings(v_result) h
     where h.starts >= v_from and h.level = v_level and h.title = v_name
  )) then
    return jsonb_build_object('ok', false, 'message',
      'That would change how the rest of the page reads, so it can''t be done here. A person can make this edit on the site.');
  end if;

  if p_apply then
    if v_field = 'how_to' then
      update public.properties set how_to = v_result, updated_by = (select auth.uid()) where id = v_property;
    else
      update public.properties set guidelines = v_result, updated_by = (select auth.uid()) where id = v_property;
    end if;
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('property', v_property, (select auth.uid()), jsonb_build_object(v_field,
      jsonb_build_object('before', to_jsonb(nullif(v_doc, '')), 'after', v_result)));
  end if;

  return jsonb_build_object(
    'ok', true,
    'property', public.property_ref(v_property),
    'field', v_field,
    'new_section', v_new,
    -- The whole field as it was, so an edit to any of it needs a new preview.
    'version', encode(sha256(convert_to(v_doc, 'UTF8')), 'hex'),
    'words', jsonb_build_object(
      'section', v_title,
      'saved', v_put,
      'replaced', case when v_from < v_to then substr(v_doc, v_from + 1, v_to - v_from) end,
      'sections', v_sections)
  );
end;
$$;
revoke all on function public.change_how_to(boolean, jsonb, boolean) from public, anon, authenticated;

-- Add a contact, or change the fields given on one.
create or replace function public.change_property_contact(p_adding boolean, p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_fields constant text[] := array['label', 'kind', 'name', 'phone', 'email', 'notes'];
  v_old public.property_contacts%rowtype;
  v_new public.property_contacts%rowtype;
  v_before jsonb;
  v_after jsonb;
  v_diff jsonb;
  v_clash jsonb;
  v_refused jsonb := public.refuse_property_edit();
begin
  if v_refused is not null then
    return v_refused;
  end if;
  if p_adding then
    v_old.property_id := (p_args ->> 'property_id')::uuid;
    v_old.kind := 'on_the_ground';
    -- Adds take turns, page and agent alike, so each sees the ones before it. Held to
    -- the end of the transaction, as in change_booking().
    perform pg_advisory_xact_lock(hashtextextended('property_contacts:' || v_old.property_id, 0));
    if public.property_ref(v_old.property_id) is null then
      return jsonb_build_object('ok', false, 'message', 'Property not found.');
    end if;
  else
    select * into v_old from public.property_contacts
     where id = (p_args ->> 'contact_id')::uuid for update;
    if not found then
      return jsonb_build_object('ok', false, 'message', 'Contact not found.');
    end if;
  end if;

  v_new := v_old;
  if p_args ? 'label' then v_new.label := public.tidy_text(p_args ->> 'label'); end if;
  if p_args ? 'kind' then v_new.kind := p_args ->> 'kind'; end if;
  if p_args ? 'name' then v_new.name := public.tidy_text(p_args ->> 'name'); end if;
  if p_args ? 'phone' then v_new.phone := public.tidy_text(p_args ->> 'phone'); end if;
  if p_args ? 'email' then v_new.email := public.tidy_text(p_args ->> 'email'); end if;
  if p_args ? 'notes' then v_new.notes := public.tidy_text(p_args ->> 'notes'); end if;
  if v_new.label is null then
    return jsonb_build_object('ok', false, 'message', 'Label is required.');
  end if;
  if v_new.kind is null or v_new.kind not in ('emergency', 'on_the_ground', 'service') then
    return jsonb_build_object('ok', false, 'message', 'That isn''t one of the places a contact can go.');
  end if;

  select jsonb_object_agg(f, to_jsonb(v_old) -> f), jsonb_object_agg(f, to_jsonb(v_new) -> f)
    into v_before, v_after from unnest(c_fields) f;
  if p_adding then
    select jsonb_object_agg(f, jsonb_build_object('after', v_after -> f)) into v_diff from unnest(c_fields) f;
  else
    select coalesce(jsonb_object_agg(f, jsonb_build_object('before', v_before -> f, 'after', v_after -> f)), '{}')
      into v_diff from unnest(c_fields) f where v_before -> f is distinct from v_after -> f;
    -- The site's form sends what it opened with. If one of the fields this
    -- changes has changed since, nothing is saved.
    select jsonb_agg(d.f order by array_position(c_fields, d.f)) into v_clash from jsonb_object_keys(v_diff) d(f)
     where p_args -> 'was' ? d.f and p_args -> 'was' -> d.f is distinct from v_before -> d.f;
    if v_clash is not null then
      return jsonb_build_object('ok', false, 'message', 'This contact has changed since.', 'changed', v_clash);
    end if;
  end if;

  -- An agent that lost an answer and started over doesn't do it twice.
  if public.agent_client_id() is not null then
    if v_diff = '{}' then
      return jsonb_build_object('ok', false, 'message', 'The contact already says that.');
    end if;
    if p_adding and exists (
      select 1 from public.property_contacts c
       where c.property_id = v_new.property_id and lower(c.label) = lower(v_new.label)
         and c.name is not distinct from v_new.name and c.phone is not distinct from v_new.phone
         and c.email is not distinct from v_new.email
    ) then
      return jsonb_build_object('ok', false, 'message', 'That contact is already there. It''s in get_property.');
    end if;
  end if;

  if p_apply then
    if p_adding then
      insert into public.property_contacts
        (property_id, label, kind, name, phone, email, notes, sort_order, updated_by)
      values (
        v_new.property_id, v_new.label, v_new.kind, v_new.name, v_new.phone, v_new.email, v_new.notes,
        -- At the end of the list.
        (select coalesce(max(c.sort_order), 0) + 10 from public.property_contacts c where c.property_id = v_new.property_id),
        (select auth.uid())
      )
      returning id into v_new.id;
    else
      update public.property_contacts
         set label = v_new.label, kind = v_new.kind, name = v_new.name, phone = v_new.phone,
             email = v_new.email, notes = v_new.notes, updated_by = (select auth.uid())
       where id = v_new.id;
    end if;
    if v_diff <> '{}' then
      insert into public.revisions (entity_type, entity_id, changed_by, diff)
      values ('property_contact', v_new.id, (select auth.uid()), v_diff);
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'property', public.property_ref(v_new.property_id),
    'id', v_new.id,
    'words', jsonb_build_object('before', case when not p_adding then v_before end, 'after', v_after)
  );
end;
$$;
revoke all on function public.change_property_contact(boolean, jsonb, boolean) from public, anon, authenticated;

create or replace function public.add_property_reminder(p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_new public.property_reminders%rowtype;
  v_words jsonb;
  v_refused jsonb := public.refuse_property_edit('Guests can''t add reminders.');
begin
  if v_refused is not null then
    return v_refused;
  end if;
  v_new.property_id := (p_args ->> 'property_id')::uuid;
  v_new.title := public.tidy_text(p_args ->> 'title');
  v_new.notes := public.tidy_text(p_args ->> 'notes');
  v_new.due_date := (p_args ->> 'due_date')::date;
  v_new.recurrence := coalesce(p_args ->> 'recurrence', 'none');
  if public.property_ref(v_new.property_id) is null then
    return jsonb_build_object('ok', false, 'message', 'Property not found.');
  end if;
  if v_new.title is null then
    return jsonb_build_object('ok', false, 'message', 'Give the reminder a short name, like "Water bill".');
  end if;
  if v_new.due_date is null then
    return jsonb_build_object('ok', false, 'message', 'A reminder needs a date.');
  end if;
  if v_new.recurrence not in ('none', 'monthly', 'quarterly', 'annually') then
    return jsonb_build_object('ok', false, 'message', 'That repeat option isn''t one we know.');
  end if;
  -- Adds take turns, page and agent alike, so each sees the ones before it. Held to
  -- the end of the transaction, as in change_booking().
  perform pg_advisory_xact_lock(hashtextextended('property_reminders:' || v_new.property_id, 0));
  if public.agent_client_id() is not null and exists (
    select 1 from public.property_reminders r
     where r.property_id = v_new.property_id and r.due_date = v_new.due_date
       and r.recurrence = v_new.recurrence and lower(r.title) = lower(v_new.title)
  ) then
    return jsonb_build_object('ok', false, 'message', 'That reminder is already there. It''s in get_calendar.');
  end if;
  v_words := jsonb_build_object('title', v_new.title, 'notes', v_new.notes);

  if p_apply then
    insert into public.property_reminders (property_id, title, notes, due_date, recurrence, created_by, updated_by)
    values (v_new.property_id, v_new.title, v_new.notes, v_new.due_date, v_new.recurrence, (select auth.uid()), (select auth.uid()))
    returning id into v_new.id;
    insert into public.revisions (entity_type, entity_id, changed_by, diff)
    values ('property_reminder', v_new.id, (select auth.uid()), jsonb_build_object(
      'title', jsonb_build_object('after', v_new.title), 'notes', jsonb_build_object('after', v_new.notes),
      'due_date', jsonb_build_object('after', v_new.due_date), 'recurrence', jsonb_build_object('after', v_new.recurrence)));
  end if;

  return jsonb_build_object(
    'ok', true, 'property', public.property_ref(v_new.property_id), 'id', v_new.id,
    'due_date', v_new.due_date, 'recurrence', v_new.recurrence, 'words', v_words);
end;
$$;
revoke all on function public.add_property_reminder(jsonb, boolean) from public, anon, authenticated;

-- On the site guests can send feedback; their agents can't. There's no history
-- entry, as on the site: every member can read the history, and only admins and
-- the sender can read feedback.
create or replace function public.add_feedback(p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_message text := public.tidy_text(p_args ->> 'message');
  v_category text := coalesce(p_args ->> 'category', 'idea');
  v_id uuid;
begin
  if (select auth.uid()) is null or not public.is_active() then
    return jsonb_build_object('ok', false, 'message', 'Please sign in to send feedback.');
  end if;
  if public.agent_client_id() is not null then
    if public.is_guest() then
      return jsonb_build_object('ok', false, 'message', 'Not authorized.');
    end if;
    -- One person's take turns, so each sees the ones before it. Held to
    -- the end of the transaction, as in change_booking().
    perform pg_advisory_xact_lock(hashtextextended('feedback:' || (select auth.uid()), 0));
    if exists (
      select 1 from public.feedback f
       where f.created_by = (select auth.uid()) and f.message = v_message
         and f.created_at > now() - interval '1 day'
    ) then
      return jsonb_build_object('ok', false, 'message', 'This member already sent exactly that today.');
    end if;
  end if;
  if v_message is null then
    return jsonb_build_object('ok', false, 'message', 'Please write a short message.');
  end if;
  if char_length(v_message) > 2000 then
    return jsonb_build_object('ok', false, 'message', 'That''s a bit long. Please keep it under 2000 characters.');
  end if;
  if v_category not in ('idea', 'problem', 'other') then
    raise exception 'unknown category' using errcode = '22023';
  end if;

  if p_apply then
    insert into public.feedback (category, message, page_url, created_by)
    values (v_category, v_message, public.tidy_text(p_args ->> 'page_url'), (select auth.uid()))
    returning id into v_id;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id, 'category', v_category,
    'words', jsonb_build_object('message', v_message));
end;
$$;
revoke all on function public.add_feedback(jsonb, boolean) from public, anon, authenticated;

-- Internal: a tool's name to its rules.
create or replace function public.run_change(p_tool text, p_args jsonb, p_apply boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  return case p_tool
    when 'add_property_how_to' then public.change_how_to(true, p_args, p_apply)
    when 'update_property_how_to' then public.change_how_to(false, p_args, p_apply)
    when 'add_property_contact' then public.change_property_contact(true, p_args, p_apply)
    when 'update_property_contact' then public.change_property_contact(false, p_args, p_apply)
    when 'add_reminder' then public.add_property_reminder(p_args, p_apply)
    when 'submit_feedback' then public.add_feedback(p_args, p_apply)
  end;
end;
$$;
revoke all on function public.run_change(text, jsonb, boolean) from public, anon, authenticated;

-- ============================================================================
-- 3. The two ways in
-- ============================================================================

-- The site's: a signed-in browser session, one step.
create or replace function public.save_change(p_tool text, p_args jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if public.agent_client_id() is not null then
    raise exception 'Agents make changes through the connector' using errcode = '42501';
  end if;
  if p_tool not in ('add_property_contact', 'update_property_contact', 'add_reminder', 'submit_feedback') then
    raise exception 'unknown change' using errcode = '22023';
  end if;
  return public.run_change(p_tool, p_args, true);
end;
$$;
revoke all on function public.save_change(text, jsonb) from public, anon;
grant execute on function public.save_change(text, jsonb) to authenticated;

-- An agent's: agent_booking()'s two steps, for the tools above.
-- Answers {outcome: 'preview' | 'done' | 'repeat' | 'refused', ...}.
create or replace function public.agent_change(p_tool text, p_args jsonb, p_confirm_token text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_conf public.agent_confirmations%rowtype;
  v_plan jsonb;
  v_done jsonb;
begin
  if not public.agent_token_live() then
    raise exception 'A connected agent only' using errcode = '42501';
  end if;

  if p_confirm_token is not null then
    select * into v_conf from public.agent_confirmation_find(p_confirm_token, p_tool, p_args);
    if v_conf.id is null then
      perform public.agent_log(p_tool, p_args, 'refused');
      return jsonb_build_object('outcome', 'refused', 'message',
        'That confirmation doesn''t match this request. Leave out confirm_token to get a new preview.');
    end if;
    if v_conf.used_at is not null then
      perform public.agent_log(p_tool, p_args, 'repeat');
      return v_conf.result || '{"outcome": "repeat"}'::jsonb;
    end if;
    if v_conf.expires_at <= now() then
      perform public.agent_log(p_tool, p_args, 'refused');
      return jsonb_build_object('outcome', 'refused', 'message',
        'That confirmation has expired. Leave out confirm_token to get a new preview.');
    end if;
  end if;

  v_plan := public.run_change(p_tool, p_args, false);
  if v_plan is null then
    raise exception 'unknown tool' using errcode = '22023';
  end if;
  if not (v_plan ->> 'ok')::boolean then
    perform public.agent_log(p_tool, p_args, 'refused');
    return v_plan || '{"outcome": "refused"}'::jsonb;
  end if;

  if p_confirm_token is null then
    perform public.agent_log(p_tool, p_args, 'preview');
    return v_plan || jsonb_build_object(
      'outcome', 'preview',
      'confirm_token', public.agent_confirmation_issue(p_tool, p_args, v_plan),
      'expires_at', now() + interval '10 minutes'
    );
  end if;

  if v_conf.state_hash <> encode(sha256(convert_to(v_plan::text, 'UTF8')), 'hex') then
    perform public.agent_log(p_tool, p_args, 'refused');
    return jsonb_build_object('outcome', 'refused', 'message',
      'Something changed since the preview, so nothing was done. Leave out confirm_token to get a new preview.');
  end if;

  v_done := public.run_change(p_tool, p_args, true);
  if not (v_done ->> 'ok')::boolean then
    perform public.agent_log(p_tool, p_args, 'refused');
    return v_done || '{"outcome": "refused"}'::jsonb;
  end if;
  update public.agent_confirmations
     -- Kept to answer a repeat: ids and outcome, no one's words.
     set used_at = now(), result = v_done - 'words'
   where id = v_conf.id;
  perform public.agent_log(p_tool, p_args, 'ok');
  return v_done || '{"outcome": "done"}'::jsonb;
end;
$$;
revoke all on function public.agent_change(text, jsonb, text) from public, anon;
grant execute on function public.agent_change(text, jsonb, text) to authenticated;

-- ============================================================================
-- 4. No other way in for an agent's token
--    Any column of any row. The functions above run as their owner, so these
--    don't apply to them.
-- ============================================================================
do $$
declare
  t text;
begin
  foreach t in array array['properties', 'property_contacts', 'property_reminders', 'feedback'] loop
    execute format('create policy "%1$s: agents add through the connector" on public.%1$I
      as restrictive for insert to authenticated
      with check ((select public.agent_client_id()) is null)', t);
    execute format('create policy "%1$s: agents change through the connector" on public.%1$I
      as restrictive for update to authenticated
      using ((select public.agent_client_id()) is null)
      with check ((select public.agent_client_id()) is null)', t);
    execute format('create policy "%1$s: agents delete nothing" on public.%1$I
      as restrictive for delete to authenticated
      using ((select public.agent_client_id()) is null)', t);
  end loop;
end;
$$;
