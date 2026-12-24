"""Database schema.

The DB is a rebuildable index over the original FIT files kept on disk: there is no
migration framework. When SCHEMA_VERSION changes, the derived tables are dropped and every
file is reparsed (see services/importer.reindex_user). Account tables are never dropped.

Every row belongs to a user. `files.user_id` is the ownership root; `sessions.user_id` and a
few others are denormalised copies so scoped queries stay single-table.
All datetimes are naive UTC.
"""
from datetime import datetime

from flask_sqlalchemy import SQLAlchemy
from sqlalchemy import event
from sqlalchemy.engine import Engine

db = SQLAlchemy()

# 2: FIT profile 21.218 (2026-10-17) - products and built-in device types are stored by name.
SCHEMA_VERSION = 2


@event.listens_for(Engine, 'connect')
def _sqlite_pragmas(dbapi_conn, _):
    cur = dbapi_conn.cursor()
    cur.execute('PRAGMA journal_mode=WAL')
    cur.execute('PRAGMA synchronous=NORMAL')
    cur.execute('PRAGMA busy_timeout=5000')
    cur.execute('PRAGMA foreign_keys=ON')
    cur.close()


def utcnow() -> datetime:
    return datetime.utcnow()


# --------------------------------------------------------------------------- accounts

class User(db.Model):
    __tablename__ = 'users'
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(64), nullable=False, unique=True)  # stored case-folded
    display_name = db.Column(db.String(120))
    password_hash = db.Column(db.String(255), nullable=False)
    role = db.Column(db.String(16), nullable=False, default='user')   # admin | user
    is_active = db.Column(db.Boolean, nullable=False, default=True)
    garmin_web_connect = db.Column(db.Boolean, nullable=False, default=False)  # admin-enabled
    created_at = db.Column(db.DateTime, default=utcnow)
    last_login_at = db.Column(db.DateTime)

    @property
    def is_admin(self) -> bool:
        return self.role == 'admin'

    def to_dict(self) -> dict:
        return {
            'id': self.id, 'username': self.username, 'display_name': self.display_name,
            'role': self.role, 'is_active': self.is_active,
            'garmin_web_connect': self.garmin_web_connect,
            'created_at': self.created_at, 'last_login_at': self.last_login_at,
        }


class DeviceToken(db.Model):
    """Remember-me tokens. Only the SHA-256 is stored; the raw token lives in the cookie."""
    __tablename__ = 'device_tokens'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    token_sha256 = db.Column(db.String(64), nullable=False, unique=True)
    device_name = db.Column(db.String(200))
    created_at = db.Column(db.DateTime, default=utcnow)
    last_used_at = db.Column(db.DateTime, default=utcnow)
    expires_at = db.Column(db.DateTime, nullable=False)
    revoked_at = db.Column(db.DateTime)


class ApiToken(db.Model):
    """A key for another program (not a browser) to read one kind of this person's data. `scope`
    names what it opens: auth.TOKEN_SCOPES lists the endpoints. Only the SHA-256 is stored. It
    does not expire; it ends when it is revoked or the account is disabled."""
    __tablename__ = 'api_tokens'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    token_sha256 = db.Column(db.String(64), nullable=False, unique=True)
    name = db.Column(db.String(100), nullable=False)          # who uses it, e.g. bikecam
    scope = db.Column(db.String(32), nullable=False)
    created_at = db.Column(db.DateTime, default=utcnow)
    last_used_at = db.Column(db.DateTime)
    revoked_at = db.Column(db.DateTime)


class Invite(db.Model):
    __tablename__ = 'invites'
    id = db.Column(db.Integer, primary_key=True)
    token_sha256 = db.Column(db.String(64), nullable=False, unique=True)
    role = db.Column(db.String(16), nullable=False, default='user')
    note = db.Column(db.String(200))
    created_by = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='SET NULL'))
    created_at = db.Column(db.DateTime, default=utcnow)
    expires_at = db.Column(db.DateTime, nullable=False)
    used_by = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='SET NULL'))
    used_at = db.Column(db.DateTime)
    revoked_at = db.Column(db.DateTime)


class Meta(db.Model):
    __tablename__ = 'meta'
    key = db.Column(db.String(64), primary_key=True)
    value = db.Column(db.String(255))


class Job(db.Model):
    """Work queue consumed by the single job worker (app/worker.py)."""
    __tablename__ = 'jobs'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    kind = db.Column(db.String(32), nullable=False)      # import | scan | reindex | sync | health
    payload = db.Column(db.Text, default='{}')
    status = db.Column(db.String(16), nullable=False, default='queued', index=True)  # queued|running|done|failed
    progress = db.Column(db.Integer, default=0)
    total = db.Column(db.Integer, default=0)
    message = db.Column(db.String(500))
    result = db.Column(db.Text)
    created_at = db.Column(db.DateTime, default=utcnow)
    started_at = db.Column(db.DateTime)
    finished_at = db.Column(db.DateTime)


# --------------------------------------------------------------------------- fit index

class FitFile(db.Model):
    __tablename__ = 'files'
    __table_args__ = (db.UniqueConstraint('user_id', 'sha256', name='uq_files_user_sha'),)
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    sha256 = db.Column(db.String(64), nullable=False)
    original_name = db.Column(db.String(255))
    size = db.Column(db.Integer)
    source = db.Column(db.String(16), default='upload')  # upload | zip | scan | garmin
    garmin_activity_id = db.Column(db.String(32), index=True)
    file_type = db.Column(db.String(32))
    manufacturer = db.Column(db.String(64))
    product = db.Column(db.String(64))
    serial_number = db.Column(db.String(32))
    time_created = db.Column(db.DateTime)
    utc_offset_s = db.Column(db.Integer)
    start_time = db.Column(db.DateTime, index=True)
    parse_status = db.Column(db.String(16), default='ok')  # ok | partial | failed
    parse_error = db.Column(db.String(500))
    message_counts = db.Column(db.Text)
    schema_version = db.Column(db.Integer, default=SCHEMA_VERSION)
    imported_at = db.Column(db.DateTime, default=utcnow)

    sessions = db.relationship('Session', backref='file', cascade='all, delete-orphan',
                               order_by='Session.idx', passive_deletes=True)


class Session(db.Model):
    """One sport leg. The unit every view works on; a triathlon file has several."""
    __tablename__ = 'sessions'
    __table_args__ = (db.Index('ix_sessions_user_start', 'user_id', 'start_time'),
                      db.Index('ix_sessions_user_sport', 'user_id', 'sport'))
    id = db.Column(db.Integer, primary_key=True)
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='CASCADE'), nullable=False, index=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False)
    idx = db.Column(db.Integer, default=0)
    name = db.Column(db.String(200))
    sport = db.Column(db.String(50), nullable=False)
    sub_sport = db.Column(db.String(50))
    start_time = db.Column(db.DateTime, nullable=False)
    timer_s = db.Column(db.Float)
    elapsed_s = db.Column(db.Float)
    distance_m = db.Column(db.Float)
    calories = db.Column(db.Integer)
    avg_hr = db.Column(db.Integer)
    max_hr = db.Column(db.Integer)
    avg_speed = db.Column(db.Float)
    max_speed = db.Column(db.Float)
    ascent_m = db.Column(db.Float)
    descent_m = db.Column(db.Float)
    avg_power = db.Column(db.Float)
    max_power = db.Column(db.Float)
    norm_power = db.Column(db.Float)
    work_j = db.Column(db.Float)
    avg_cadence = db.Column(db.Float)
    max_cadence = db.Column(db.Float)
    avg_temp = db.Column(db.Float)
    te_aerobic = db.Column(db.Float)
    te_anaerobic = db.Column(db.Float)
    pool_length_m = db.Column(db.Float)
    num_laps = db.Column(db.Integer)
    start_lat = db.Column(db.Float)
    start_lon = db.Column(db.Float)
    vo2max = db.Column(db.Float)
    # True when the watch merely repeated its stored estimate into this file rather than
    # recalculating: cycling needs a power meter, and non-running/cycling sports never
    # produce one at all. A carried-forward value is not a measurement of this activity.
    vo2max_carried = db.Column(db.Boolean, nullable=False, default=False)
    # derived at import (services/metrics.py)
    n_records = db.Column(db.Integer, default=0)
    trimmed_s = db.Column(db.Integer)      # set when a manual trim shortened this leg
    excluded = db.Column(db.Boolean, nullable=False, default=False, index=True)
    has_gps = db.Column(db.Boolean, default=False)
    has_power = db.Column(db.Boolean, default=False)
    trimp = db.Column(db.Float)
    tss = db.Column(db.Float)
    intensity_factor = db.Column(db.Float)
    load = db.Column(db.Float)
    load_model = db.Column(db.String(8))
    efficiency = db.Column(db.Float)     # speed-or-power per heart beat
    decoupling = db.Column(db.Float)     # % drift, first vs second half
    total_strokes = db.Column(db.Integer)
    avg_swolf = db.Column(db.Float)
    total_sets = db.Column(db.Integer)
    total_reps = db.Column(db.Integer)
    volume_kg = db.Column(db.Float)

    laps = db.relationship('Lap', cascade='all, delete-orphan', order_by='Lap.idx', passive_deletes=True)
    lengths = db.relationship('Length', cascade='all, delete-orphan', order_by='Length.idx', passive_deletes=True)
    sets = db.relationship('StrengthSet', cascade='all, delete-orphan', order_by='StrengthSet.idx', passive_deletes=True)
    best_efforts = db.relationship('BestEffort', cascade='all, delete-orphan', passive_deletes=True)
    zone_times = db.relationship('ZoneTime', cascade='all, delete-orphan', passive_deletes=True)


class SessionTrim(db.Model):
    """A manual 'the activity really ended here' mark: the watch kept recording afterwards.

    Keyed by (file, leg index) rather than session id, because a re-index deletes and recreates
    session rows - a trim stored on the session itself would silently vanish. Samples are never
    deleted; the trim only decides which of them the derived figures are computed over.
    """
    __tablename__ = 'session_trims'
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='CASCADE'), primary_key=True)
    idx = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    end_t = db.Column(db.Integer, nullable=False)     # seconds from the leg start
    created_at = db.Column(db.DateTime, default=utcnow)


class SessionExclusion(db.Model):
    """Marks an activity as "not training": kept, viewable, but out of load, volume and trends.

    For recordings that are not exercise at all - this archive has five days of sailboat GPS
    tracking (sub_sport `track_me`, 45.6 h) that would otherwise count as 15 % of a year's
    training volume. Keyed by (file, leg) like SessionTrim, so a re-index cannot lose it.
    """
    __tablename__ = 'session_exclusions'
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='CASCADE'), primary_key=True)
    idx = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    reason = db.Column(db.String(200))
    created_at = db.Column(db.DateTime, default=utcnow)


class SessionSport(db.Model):
    """A corrected sport: the watch recorded a bike ride as a run, or the wrong profile was picked.

    Matters beyond the label - running best efforts, TSS (cycling only) and the plausibility
    limits all follow the sport, so a ride saved as a run sets impossible running records.
    Keyed by (file, leg) like SessionTrim so a re-index keeps it; the recorded sport is kept
    alongside so the activity page can say what it was and undo it.
    """
    __tablename__ = 'session_sports'
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='CASCADE'), primary_key=True)
    idx = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    sport = db.Column(db.String(50), nullable=False)
    sub_sport = db.Column(db.String(50))
    recorded_sport = db.Column(db.String(50))
    recorded_sub_sport = db.Column(db.String(50))
    created_at = db.Column(db.DateTime, default=utcnow)


class Lap(db.Model):
    __tablename__ = 'laps'
    id = db.Column(db.Integer, primary_key=True)
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), nullable=False, index=True)
    idx = db.Column(db.Integer)
    start_time = db.Column(db.DateTime)
    timer_s = db.Column(db.Float)
    elapsed_s = db.Column(db.Float)
    distance_m = db.Column(db.Float)
    avg_hr = db.Column(db.Integer)
    max_hr = db.Column(db.Integer)
    avg_speed = db.Column(db.Float)
    max_speed = db.Column(db.Float)
    avg_power = db.Column(db.Float)
    max_power = db.Column(db.Float)
    norm_power = db.Column(db.Float)
    avg_cadence = db.Column(db.Float)
    ascent_m = db.Column(db.Float)
    descent_m = db.Column(db.Float)
    calories = db.Column(db.Integer)
    intensity = db.Column(db.String(24))
    trigger = db.Column(db.String(24))
    swim_stroke = db.Column(db.String(24))
    num_lengths = db.Column(db.Integer)


class Record(db.Model):
    """1 Hz samples. Clustered on (session_id, idx) and WITHOUT ROWID so one session's series
    is a single sequential range read. Never scanned across sessions."""
    __tablename__ = 'records'
    __table_args__ = {'sqlite_with_rowid': False}
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), primary_key=True)
    idx = db.Column(db.Integer, primary_key=True)
    t = db.Column(db.Integer)            # seconds since session start
    hr = db.Column(db.Integer)
    speed = db.Column(db.Float)          # m/s
    dist = db.Column(db.Float)           # m
    lat = db.Column(db.Float)
    lon = db.Column(db.Float)
    alt = db.Column(db.Float)
    cad = db.Column(db.Integer)
    power = db.Column(db.Integer)
    temp = db.Column(db.Integer)
    grade = db.Column(db.Float)
    lrb = db.Column(db.Float)            # left share of power, %
    vo = db.Column(db.Float)             # vertical oscillation, mm
    vr = db.Column(db.Float)             # vertical ratio, %
    gct = db.Column(db.Float)            # ground contact (stance) time, ms
    gct_bal = db.Column(db.Float)        # stance time balance, % left
    step_len = db.Column(db.Float)       # mm
    l_te = db.Column(db.Float)           # torque effectiveness %
    r_te = db.Column(db.Float)
    l_ps = db.Column(db.Float)           # pedal smoothness %
    r_ps = db.Column(db.Float)


RECORD_COLUMNS = [c.name for c in Record.__table__.columns]


class Length(db.Model):
    __tablename__ = 'lengths'
    id = db.Column(db.Integer, primary_key=True)
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), nullable=False, index=True)
    idx = db.Column(db.Integer)
    start_time = db.Column(db.DateTime)
    timer_s = db.Column(db.Float)
    length_type = db.Column(db.String(16))
    stroke = db.Column(db.String(24))
    strokes = db.Column(db.Integer)
    avg_speed = db.Column(db.Float)
    cadence = db.Column(db.Integer)
    swolf = db.Column(db.Float)


class StrengthSet(db.Model):
    __tablename__ = 'sets'
    id = db.Column(db.Integer, primary_key=True)
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), nullable=False, index=True)
    idx = db.Column(db.Integer)
    start_time = db.Column(db.DateTime)
    duration_s = db.Column(db.Float)
    set_type = db.Column(db.String(16))
    category = db.Column(db.String(64))
    subtype = db.Column(db.String(64))
    reps = db.Column(db.Integer)
    weight_kg = db.Column(db.Float)


class Device(db.Model):
    __tablename__ = 'devices'
    id = db.Column(db.Integer, primary_key=True)
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='CASCADE'), nullable=False, index=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    seen_at = db.Column(db.DateTime)
    device_index = db.Column(db.String(16))
    manufacturer = db.Column(db.String(64))
    product = db.Column(db.String(64))
    serial = db.Column(db.String(32))
    device_type = db.Column(db.String(64))
    source_type = db.Column(db.String(32))
    sw_version = db.Column(db.String(16))
    battery_status = db.Column(db.String(16))
    battery_voltage = db.Column(db.Float)
    operating_time_s = db.Column(db.Integer)


class ProfileSnapshot(db.Model):
    """Body + zone settings as the watch knew them when an activity was recorded."""
    __tablename__ = 'profile_snapshots'
    id = db.Column(db.Integer, primary_key=True)
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='CASCADE'), nullable=False, index=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False)
    at = db.Column(db.DateTime, index=True)
    weight_kg = db.Column(db.Float)
    height_m = db.Column(db.Float)
    resting_hr = db.Column(db.Integer)
    max_hr = db.Column(db.Integer)
    threshold_hr = db.Column(db.Integer)
    ftp = db.Column(db.Integer)
    activity_class = db.Column(db.Float)
    gender = db.Column(db.String(8))


class BestEffort(db.Model):
    __tablename__ = 'best_efforts'
    __table_args__ = (db.Index('ix_best_user_kind_window', 'user_id', 'kind', 'window'),)
    id = db.Column(db.Integer, primary_key=True)
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), nullable=False, index=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False)
    at = db.Column(db.DateTime)
    sport = db.Column(db.String(50))
    kind = db.Column(db.String(8))       # power (window = seconds, value = W) | pace (window = m, value = s)
    window = db.Column(db.Integer)
    value = db.Column(db.Float)
    offset_s = db.Column(db.Integer)


class ZoneTime(db.Model):
    __tablename__ = 'zone_time'
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), primary_key=True)
    kind = db.Column(db.String(8), primary_key=True)   # hr | power
    zone = db.Column(db.Integer, primary_key=True)
    seconds = db.Column(db.Integer)


# --------------------------------------------------------------------------- garmin sync

class GarminAccount(db.Model):
    __tablename__ = 'garmin_accounts'
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True)
    status = db.Column(db.String(24), default='disconnected')  # ok | login_required | disconnected
    connected_at = db.Column(db.DateTime)
    last_sync_at = db.Column(db.DateTime)
    last_error = db.Column(db.String(500))
    backfill_done = db.Column(db.Boolean, default=False)
    health_synced_to = db.Column(db.Date)


class GarminActivity(db.Model):
    """Resume state for the sync, and the metadata FIT files lack (activity name)."""
    __tablename__ = 'garmin_activities'
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True)
    activity_id = db.Column(db.String(32), primary_key=True)
    name = db.Column(db.String(200))
    type_key = db.Column(db.String(64))
    start_time = db.Column(db.DateTime)
    list_json = db.Column(db.Text)
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='SET NULL'))
    status = db.Column(db.String(16), default='new', index=True)  # new|imported|duplicate|no_original|failed
    error = db.Column(db.String(500))
    attempts = db.Column(db.Integer, default=0)
    fetched_at = db.Column(db.DateTime)


class DailyHealth(db.Model):
    __tablename__ = 'daily_health'
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True)
    day = db.Column(db.Date, primary_key=True)
    resting_hr = db.Column(db.Integer)
    hrv_avg = db.Column(db.Float)
    hrv_status = db.Column(db.String(24))
    sleep_s = db.Column(db.Integer)
    sleep_score = db.Column(db.Integer)
    bb_min = db.Column(db.Integer)
    bb_max = db.Column(db.Integer)
    stress_avg = db.Column(db.Integer)
    weight_kg = db.Column(db.Float)
    vo2max_run = db.Column(db.Float)
    vo2max_bike = db.Column(db.Float)
    training_status = db.Column(db.String(32))
    readiness = db.Column(db.Integer)
    # Garmin's own monthly load split, with its aerobic-low / aerobic-high / anaerobic targets.
    load_aerobic_low = db.Column(db.Float)
    load_aerobic_high = db.Column(db.Float)
    load_anaerobic = db.Column(db.Float)


class SessionWeightFix(db.Model):
    """Power and calories rescaled because the watch held someone else's body weight.

    Garmin's running power and its calories scale with the weight in the watch. When that was
    below the person's weight_min_kg (a shared scale), the importer rescales them to the nearest
    plausible weight and records what it did here, with the watch's own figures. Derived: a
    re-index recomputes it, so it is keyed by session like the other derived tables.
    """
    __tablename__ = 'session_weight_fixes'
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    watch_kg = db.Column(db.Float, nullable=False)       # what the watch had
    used_kg = db.Column(db.Float, nullable=False)        # what fitmon scaled to
    weight_from = db.Column(db.String(64))               # where used_kg came from, and its date
    factor = db.Column(db.Float, nullable=False)
    power_scaled = db.Column(db.Boolean, nullable=False, default=False)
    calories_scaled = db.Column(db.Boolean, nullable=False, default=False)
    watch_avg_power = db.Column(db.Float)
    watch_calories = db.Column(db.Integer)


# --------------------------------------------------------------------------- route library

class Route(db.Model):
    """A saved running or cycling route. The original is the GeoJSON file
    users/<id>/routes/<uuid>.geojson (services/routelib.py); this row indexes it and can be
    rebuilt from the files, like the rest of the index."""
    __tablename__ = 'routes'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    uuid = db.Column(db.String(32), nullable=False, unique=True)
    name = db.Column(db.String(200), nullable=False)
    sport = db.Column(db.String(16), nullable=False)        # run | hike | road | gravel | mtb | bike
    kind = db.Column(db.String(16))                          # loop | out_back | a_b
    distance_m = db.Column(db.Float)
    ascent_m = db.Column(db.Float)
    unpaved_pct = db.Column(db.Float)
    start_lat = db.Column(db.Float)
    start_lon = db.Column(db.Float)
    min_lat = db.Column(db.Float)
    min_lon = db.Column(db.Float)
    max_lat = db.Column(db.Float)
    max_lon = db.Column(db.Float)
    parent_id = db.Column(db.Integer, db.ForeignKey('routes.id', ondelete='SET NULL'), index=True)
    source = db.Column(db.String(16))                        # activity | planned | drawn
    source_file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='SET NULL'))
    source_idx = db.Column(db.Integer)
    notes = db.Column(db.Text)
    starred = db.Column(db.Boolean, nullable=False, default=False)
    created_at = db.Column(db.DateTime, default=utcnow)
    updated_at = db.Column(db.DateTime, default=utcnow)


class RouteMatch(db.Model):
    """An activity that followed a route. Keyed by (file, leg) like SessionTrim, because a
    re-index gives sessions new ids; the matcher recomputes these whenever it is asked."""
    __tablename__ = 'route_matches'
    route_id = db.Column(db.Integer, db.ForeignKey('routes.id', ondelete='CASCADE'), primary_key=True)
    file_id = db.Column(db.Integer, db.ForeignKey('files.id', ondelete='CASCADE'), primary_key=True)
    idx = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    direction = db.Column(db.String(4))                      # fwd | rev
    match_pct = db.Column(db.Float)


class SessionShape(db.Model):
    """An activity's GPS line resampled every 25 m: what route matching, suggested routes and
    the 'ground you know' score compare, instead of re-reading every 1 Hz sample. Derived and
    filled lazily (routelib.ensure_shapes), so a re-index simply drops and recomputes it."""
    __tablename__ = 'session_shapes'
    session_id = db.Column(db.Integer, db.ForeignKey('sessions.id', ondelete='CASCADE'), primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    file_id = db.Column(db.Integer, nullable=False)
    idx = db.Column(db.Integer, nullable=False)
    family = db.Column(db.String(8))                         # foot | bike | None (not a routable sport)
    distance_m = db.Column(db.Float)
    start_lat = db.Column(db.Float)
    start_lon = db.Column(db.Float)
    min_lat = db.Column(db.Float)
    min_lon = db.Column(db.Float)
    max_lat = db.Column(db.Float)
    max_lon = db.Column(db.Float)
    coords = db.Column(db.Text)                              # JSON [[lon, lat], ...]
    matched = db.Column(db.Boolean, nullable=False, default=False)   # compared with the routes yet?


class RouteSuggestionHidden(db.Model):
    """A suggested route the person said no to ("Hide")."""
    __tablename__ = 'route_suggestions_hidden'
    user_id = db.Column(db.Integer, db.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True)
    key = db.Column(db.String(64), primary_key=True)
    created_at = db.Column(db.DateTime, default=utcnow)


# Tables rebuilt by a reindex. Account, job and sync-state tables are not listed on purpose.
DERIVED_TABLES = ['zone_time', 'best_efforts', 'profile_snapshots', 'devices', 'sets',
                  'lengths', 'records', 'laps', 'sessions']
