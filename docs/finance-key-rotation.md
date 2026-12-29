# My Finances: the master key, and how to rotate it

PRD 42. For Dan. Allow about 20 minutes, at a quiet time.

`FINANCE_KEK` is the master key for every member's My Finances vault. Each file, and each saved version of a statement line, has its own key, and those keys are stored wrapped by this one. It lives in Vercel's **Production** environment and nowhere else on the site.

## Keep your own copy

**If this key is lost, every file and every statement in every vault is lost.** There is no reset. Keep a copy in a password manager entry only you can open, together with its version number. Do this before anyone uploads anything real. Vercel can't show you a value that was saved as Sensitive, so don't rely on reading it back.

The key is 32 random bytes, written as base64 (`openssl rand -base64 32`) or as 64 hex digits. Anything else is refused, and the page says My Finances isn't set up.

## When to rotate

- Someone who shouldn't have the key may have seen it.
- A person or machine that could read Vercel's Production environment no longer should.

**What rotating can't do.** An old database backup still holds file keys wrapped by the old key. Someone with the old key **and** an old copy of the database and files can still read those files. Rotating protects what is stored from now on. If you believe both leaked, treat the existing files as exposed.

## Steps

The version starts at 1 when `FINANCE_KEK_VERSION` isn't set. The example goes from 1 to 2.

1. **Make the new key:** `openssl rand -base64 32`. Save it in the password manager as version 2. Keep version 1 there too.
2. **Give the site both keys.** In Vercel, Production only:

   | Variable | Value |
   |---|---|
   | `FINANCE_KEK` | the new key |
   | `FINANCE_KEK_VERSION` | `2` |
   | `FINANCE_KEK_OLD` | the old key |
   | `FINANCE_KEK_OLD_VERSION` | `1` |

3. **Redeploy** production. Open My Finances, one file and one statement. Everything should still work, because the site can read both versions. New uploads already use version 2.
4. **Dry run**, on a machine you trust, from an up-to-date checkout of `main`. It changes nothing. Put the four values above and `DATABASE_URL` in the environment for this one terminal only, never in a file in the repo:

   ```bash
   read -rs FINANCE_KEK && export FINANCE_KEK           # paste, then Enter
   read -rs FINANCE_KEK_OLD && export FINANCE_KEK_OLD
   read -rs DATABASE_URL && export DATABASE_URL         # a direct or session connection
   export FINANCE_KEK_VERSION=2 FINANCE_KEK_OLD_VERSION=1
   npx tsx scripts/rotate-finance-kek.ts
   ```

5. **Apply:** the same command with `--apply`. It runs in one transaction, so it either finishes or changes nothing. It is safe to run again.
6. **Check** that nothing useful is left on the old version:

   ```sql
   select 'documents' as what, kek_version, count(*) from personal_finance_documents group by 2
   union all
   select 'shares', kek_version, count(*) from personal_finance_shares group by 2
   union all
   select 'lines', kek_version, count(*) from personal_finance_items group by 2
   union all
   select 'earlier lines', kek_version, count(*) from personal_finance_item_versions group by 2;
   ```

   Only rows the script listed as skipped should still say version 1.
7. **Remove** `FINANCE_KEK_OLD` and `FINANCE_KEK_OLD_VERSION` from Vercel, redeploy, and open one file and one statement again.
8. Close the terminal. Keep the old key in the password manager for as long as you keep database backups from before the rotation.

## What to expect

- **Skipped rows.** The script lists any document, statement line or share it can't open and leaves it alone. The site can't open those either. They are damaged, or were written straight into the database. Don't edit them to make them pass; find out where they came from.
- **"Not one row opened with FINANCE_KEK_OLD."** The old key or its version is wrong. Nothing was changed. You will also see this if you run it again after a rotation that skipped rows: only those rows are left, and there is nothing more to do.
- **New-browser emails.** Everyone gets one "new browser" email the next time they open My Finances, because the site recognizes browsers using the master key. Warn the family first.

## Testing the script

`npx tsx evals/finance-crypto/rotation.ts` runs the real script against a scratch local database with throwaway keys and made-up rows. Its header says how to set one up. It refuses anything but a local server.
