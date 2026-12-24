"""fitmon-admin: bootstrap the first account, recover when a password is lost, re-index a user."""
import argparse
import getpass
import sys

from rich.console import Console
from rich.table import Table
from rich_argparse import RichHelpFormatter

console = Console()


def _password(args) -> str:
    if args.password:
        return args.password
    first = getpass.getpass('Password: ')
    if first != getpass.getpass('Again: '):
        console.print('[red]Passwords do not match.[/red]')
        sys.exit(1)
    return first


def _find(username):
    from ..auth import normalize_username
    from ..models import User
    user = User.query.filter_by(username=normalize_username(username)).first()
    if not user:
        console.print(f'[red]No such user:[/red] {username}')
        sys.exit(1)
    return user


def main() -> int:
    parser = argparse.ArgumentParser(prog='fitmon-admin', description='Manage fitmon accounts.',
                                     formatter_class=RichHelpFormatter)
    sub = parser.add_subparsers(dest='command', required=True)

    create = sub.add_parser('create-user', help='create an account', formatter_class=RichHelpFormatter)
    create.add_argument('-u', '--username', required=True)
    create.add_argument('-p', '--password', help='omit to be prompted (preferred)')
    create.add_argument('-n', '--name', help='display name')
    create.add_argument('-a', '--admin', action='store_true', help='grant the admin role')

    reset = sub.add_parser('reset-password', help='set a new password and log the user out everywhere',
                           formatter_class=RichHelpFormatter)
    reset.add_argument('-u', '--username', required=True)
    reset.add_argument('-p', '--password')

    sub.add_parser('list-users', help='list accounts', formatter_class=RichHelpFormatter)

    for name, text in (('disable-user', 'block login'), ('enable-user', 'allow login again')):
        p = sub.add_parser(name, help=text, formatter_class=RichHelpFormatter)
        p.add_argument('-u', '--username', required=True)

    reindex = sub.add_parser('reindex', formatter_class=RichHelpFormatter,
                             help="re-index one user's files in this process (the worker's job, without waiting for it)")
    reindex.add_argument('-u', '--username', required=True)
    reindex.add_argument('-s', '--stale', action='store_true', help='only files not yet at the current schema version')

    invite = sub.add_parser('invite', help='create a one-time invite link', formatter_class=RichHelpFormatter)
    invite.add_argument('-a', '--admin', action='store_true')
    invite.add_argument('-n', '--note')

    token = sub.add_parser('create-token', formatter_class=RichHelpFormatter,
                           help='make a read-only key for another program; prints only the key on stdout')
    token.add_argument('-u', '--username', required=True)
    token.add_argument('-n', '--name', required=True, help='which program uses it, e.g. bikecam')
    token.add_argument('-s', '--scope', required=True, help='what it opens, e.g. cycle-routes')

    tokens = sub.add_parser('list-tokens', help="one user's keys for other programs", formatter_class=RichHelpFormatter)
    tokens.add_argument('-u', '--username', required=True)

    revoke = sub.add_parser('revoke-token', help='end a key at once', formatter_class=RichHelpFormatter)
    revoke.add_argument('-u', '--username', required=True)
    revoke.add_argument('-i', '--id', type=int, required=True, help='id from list-tokens')

    args = parser.parse_args()

    from .. import auth, create_app
    from ..models import ApiToken, User, db
    from ..settings import get_global_settings
    app = create_app()
    with app.app_context():
        if args.command == 'create-user':
            # Check before prompting: nobody should type a password twice to learn the name is taken.
            if User.query.filter_by(username=auth.normalize_username(args.username)).first():
                console.print(f'[red]That username is taken.[/red] To change its password: '
                              f'fitmon-admin reset-password -u {args.username}')
                return 1
            try:
                user = auth.create_user(args.username, _password(args),
                                        role='admin' if args.admin else 'user', display_name=args.name)
            except ValueError as exc:
                console.print(f'[red]{exc}[/red]')
                return 1
            console.print(f'[green]Created[/green] {user.username} (id {user.id}, {user.role})')
        elif args.command == 'reset-password':
            user = _find(args.username)
            password = _password(args)
            problem = auth.validate_new_password(password)
            if problem:
                console.print(f'[red]{problem}[/red]')
                return 1
            user.password_hash = auth.hash_password(password)
            db.session.commit()
            n = auth.revoke_all_tokens(user.id)
            console.print(f'[green]Password reset[/green] for {user.username}; {n} remembered session(s) ended')
        elif args.command == 'list-users':
            table = Table(header_style='bold cyan')
            for col in ('id', 'username', 'role', 'active', 'garmin web', 'last login'):
                table.add_column(col)
            for u in User.query.order_by(User.id).all():
                table.add_row(str(u.id), u.username, u.role, 'yes' if u.is_active else '[red]no[/red]',
                              'on' if u.garmin_web_connect else 'off', str(u.last_login_at or '-'))
            console.print(table)
        elif args.command in ('disable-user', 'enable-user'):
            user = _find(args.username)
            user.is_active = args.command == 'enable-user'
            db.session.commit()
            if not user.is_active:
                auth.revoke_all_tokens(user.id)
            console.print(f'{user.username}: active={user.is_active}')
        elif args.command == 'reindex':
            # The same as a 'reindex' job, run here: the worker does not reload code on munchlax,
            # so after a parser change this runs the new code without restarting it.
            from rich.progress import Progress
            from ..models import SCHEMA_VERSION, FitFile
            from ..services import importer
            user = _find(args.username)
            q = FitFile.query.filter_by(user_id=user.id)
            if args.stale:
                q = q.filter(FitFile.schema_version != SCHEMA_VERSION)
            ids = [f.id for f in q.order_by(FitFile.start_time).all()]
            counts: dict = {}
            with Progress(console=console) as bar:
                task = bar.add_task(f're-indexing {user.username}', total=len(ids))
                for file_id in ids:
                    row = db.session.get(FitFile, file_id)
                    if row:
                        status = importer.reindex_file(app.config['FITMON_HOME'], row)
                        counts[status] = counts.get(status, 0) + 1
                    bar.advance(task)
            console.print(f'[green]Re-indexed[/green] {len(ids)} file(s): ' + ', '.join(f'{k} {v}' for k, v in counts.items()))
        elif args.command == 'create-token':
            user = _find(args.username)
            try:
                row, raw = auth.create_api_token(user, args.name, args.scope)
            except ValueError as exc:
                Console(stderr=True).print(f'[red]{exc}[/red]')
                return 1
            # The key alone on stdout, so it can go straight into a file without being shown.
            print(raw)
            Console(stderr=True).print(f'[green]Created[/green] token {row.id} for {row.name} '
                                       f'({row.scope}, {user.username}). It cannot be shown again.')
        elif args.command == 'list-tokens':
            user = _find(args.username)
            table = Table(header_style='bold cyan')
            for col in ('id', 'name', 'scope', 'created (UTC)', 'last used (UTC)', 'state'):
                table.add_column(col)
            for t in ApiToken.query.filter_by(user_id=user.id).order_by(ApiToken.id).all():
                table.add_row(str(t.id), t.name, t.scope, f'{t.created_at:%Y-%m-%d %H:%M}',
                              f'{t.last_used_at:%Y-%m-%d %H:%M}' if t.last_used_at else '-',
                              '[red]revoked[/red]' if t.revoked_at else 'active')
            console.print(table)
        elif args.command == 'revoke-token':
            row = ApiToken.query.filter_by(id=args.id, user_id=_find(args.username).id).first()
            if not row:
                console.print(f'[red]{args.username} has no token {args.id}.[/red]')
                return 1
            auth.revoke_api_token(row)
            console.print(f'Token {row.id} ({row.name}) is revoked.')
        elif args.command == 'invite':
            admin = User.query.filter_by(role='admin').order_by(User.id).first()
            _, raw = auth.create_invite(admin.id if admin else None,
                                        role='admin' if args.admin else 'user', note=args.note)
            base = get_global_settings(app.config['FITMON_HOME'])['public_base_url'] or 'http://localhost:8640'
            console.print(f'Invite (valid {auth.INVITE_DAYS} days, single use):\n  {base.rstrip("/")}/invite/{raw}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
