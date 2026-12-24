"""Keys for other programs: what they open, and that they open nothing else."""
from datetime import datetime

import pytest

from .conftest import SAMPLE_POWER
from .test_routes import square

URL = '/api/export/cycle-routes'


@pytest.fixture
def rides(app, alice, home):
    """One saved gravel route followed by one ride, a loop elsewhere ridden twice, and a run."""
    from app.models import FitFile, Record, Session, db
    from app.services import routelib
    loop = square()
    other = [[c[0] + 0.04, c[1], c[2]] for c in loop]
    with app.app_context():
        for k, (sport, line) in enumerate([('cycling', loop), ('cycling', other), ('cycling', other),
                                           ('running', loop), ('running', loop)]):
            f = FitFile(user_id=alice.user_id, sha256=f'{k:064d}', original_name=f'{k}.fit')
            db.session.add(f)
            db.session.flush()
            s = Session(file_id=f.id, user_id=alice.user_id, idx=0, sport=sport, has_gps=True, avg_hr=140,
                        avg_power=180, start_time=datetime(2026, 5, 1 + k, 9), distance_m=2000)
            db.session.add(s)
            db.session.flush()
            db.session.add_all(Record(session_id=s.id, idx=i, t=i, lon=c[0], lat=c[1], alt=c[2], hr=140, power=180)
                               for i, c in enumerate(line))
        db.session.commit()
        plan = [{'kind': 'track', 'coords': loop}]
        routelib.save(home, alice.user_id, {'name': 'Saved loop', 'sport': 'gravel', 'plan': plan, 'notes': 'private'})
        routelib.save(home, alice.user_id, {'name': 'Running loop', 'sport': 'run', 'plan': plan})


@pytest.fixture
def make_token(app):
    def _make(user_id, name='bikecam', scope='cycle-routes'):
        from app import auth
        from app.models import User, db
        with app.app_context():
            token, raw = auth.create_api_token(db.session.get(User, user_id), name, scope)
            return token.id, raw
    return _make


def bearer(raw):
    return {'Authorization': f'Bearer {raw}'}


def test_token_reads_saved_and_suggested_cycling_routes(app, alice, rides, make_token):
    _, raw = make_token(alice.user_id)
    resp = app.test_client().get(URL, headers=bearer(raw))
    assert resp.status_code == 200
    data = resp.get_json()
    assert data['type'] == 'FeatureCollection' and data['pending'] == 0
    saved, suggested = data['features']                      # the runs are not there
    assert (saved['properties']['status'], saved['properties']['name']) == ('saved', 'Saved loop')
    assert (saved['properties']['sport'], saved['properties']['kind']) == ('gravel', 'loop')
    assert saved['properties']['rides'] == 1 and saved['properties']['last_ride'] == '2026-05-01T09:00:00Z'
    assert suggested['properties']['status'] == 'suggested' and suggested['properties']['rides'] == 2
    assert suggested['properties']['last_ride'] == '2026-05-03T09:00:00Z'
    for f in data['features']:
        # Exactly these: a new property here must be a decision, it leaves the app.
        assert set(f['properties']) == {'id', 'status', 'name', 'sport', 'kind', 'distance_m', 'rides', 'last_ride'}
        assert f['properties']['distance_m'] == pytest.approx(2000, rel=0.02)
        assert f['geometry']['type'] == 'LineString' and all(len(c) == 2 for c in f['geometry']['coordinates'])


def test_token_opens_nothing_else(app, alice, make_token, import_file):
    """Every private endpoint, GET and write, found from the URL map. The client is also logged
    in as an admin: the cookie must not widen what the token opens."""
    from app import auth
    import_file(alice.user_id, SAMPLE_POWER)
    _, raw = make_token(alice.user_id)
    tried = 0
    for rule in app.url_map.iter_rules():
        if rule.endpoint in auth.PUBLIC_ENDPOINTS or rule.rule == URL:
            continue
        url = rule.rule
        for arg in rule.arguments:
            url = url.replace(f'<int:{arg}>', '1').replace(f'<{arg}>', '1')
        for method in rule.methods - {'HEAD', 'OPTIONS'}:
            for client in (app.test_client(), alice.client):
                resp = client.open(url, method=method, headers={**bearer(raw), 'X-CSRF-Token': alice.csrf})
                assert resp.status_code == 403, (method, url, resp.status_code)
            tried += 1
    assert tried > 60
    assert app.test_client().post(URL, headers=bearer(raw)).status_code == 405


def test_missing_wrong_revoked_and_disabled(app, alice, bob, make_token):
    from app.models import User, db
    client = app.test_client()
    assert client.get(URL).status_code == 401
    assert client.get(URL, headers=bearer('fitmon_nope')).status_code == 401
    assert alice.get(URL, headers=bearer('')).status_code == 401      # a bad token is not rescued by a cookie
    token_id, raw = make_token(alice.user_id)
    assert client.get(URL, headers=bearer(raw)).status_code == 200
    listed = alice.get('/api/auth/api-tokens').get_json()['tokens']
    assert [t['name'] for t in listed] == ['bikecam'] and listed[0]['last_used_at']
    assert raw not in str(listed)
    assert alice.post(f'/api/auth/api-tokens/{token_id}/revoke').status_code == 200
    assert client.get(URL, headers=bearer(raw)).status_code == 401
    assert alice.get('/api/auth/api-tokens').get_json()['tokens'] == []

    _, bobs = make_token(bob.user_id)
    assert client.get(URL, headers=bearer(bobs)).status_code == 200
    with app.app_context():
        db.session.get(User, bob.user_id).is_active = False
        db.session.commit()
    assert client.get(URL, headers=bearer(bobs)).status_code == 401


def test_admin_cli_makes_lists_and_revokes(app, make_user, monkeypatch, capsys):
    from app.cli import admin
    from app.models import ApiToken
    make_user('carol')

    def run(*args):
        monkeypatch.setattr('sys.argv', ['fitmon-admin', *args])
        return admin.main()

    assert run('create-token', '-u', 'carol', '-n', 'bikecam', '-s', 'cycle-routes') == 0
    raw = capsys.readouterr().out.strip()                    # the key and nothing else on stdout
    assert raw.startswith('fitmon_') and len(raw.split()) == 1
    client = app.test_client()
    assert client.get(URL, headers=bearer(raw)).status_code == 200
    with app.app_context():
        row = ApiToken.query.one()
        assert row.token_sha256 != raw
        token_id = str(row.id)
    assert run('list-tokens', '-u', 'carol') == 0
    assert run('revoke-token', '-u', 'carol', '-i', token_id) == 0
    assert raw not in capsys.readouterr().out
    assert client.get(URL, headers=bearer(raw)).status_code == 401
    assert run('create-token', '-u', 'carol', '-n', 'x', '-s', 'everything') == 1
    assert capsys.readouterr().out == ''
