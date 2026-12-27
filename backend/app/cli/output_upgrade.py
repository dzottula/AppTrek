"""Review legacy output caps, then clear explicitly selected records atomically."""
import argparse
import hashlib
import json
import os

from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session

from app.models.gateway import Colleague, ColleagueRevision, ModelConfig, ModelProvider
from app.services.audit import record_audit
from app.services.gateway import active_revision


def inventory(db):
    records = []
    for model in (ModelProvider, ModelConfig):
        for row in db.scalars(select(model).where(model.max_output_tokens.is_not(None))
                              .order_by(model.id).execution_options(populate_existing=True)):
            records.append(dict(kind=model.__tablename__, id=str(row.id),
                                value=row.max_output_tokens, updated=str(row.updated_at),
                                reported=getattr(row, "reported_output", None)))
    history = 0
    revisions = db.scalars(select(ColleagueRevision).order_by(
        ColleagueRevision.colleague_id, ColleagueRevision.revision_number.desc()))
    seen = set()
    for rev in revisions:
        if rev.colleague_id in seen:
            history += int(rev.max_tokens is not None)
        elif rev.max_tokens is not None:
            records.append(dict(kind="colleague_revision", id=str(rev.id),
                                value=rev.max_tokens, revision=rev.revision_number,
                                status=db.get(Colleague, rev.colleague_id).status))
        seen.add(rev.colleague_id)
    digest = hashlib.sha256(json.dumps(records, sort_keys=True).encode()).hexdigest()
    return dict(records=records, historical_caps=history, fingerprint=digest)


def apply_review(db, fingerprint, selected):
    # Maintenance transaction. Serialize operators and exclude competing
    # updates, including inserts of new immutable revisions, until commit.
    db.execute(text("SET LOCAL lock_timeout = '15s'"))
    db.execute(text("LOCK TABLE colleague, colleague_revision, model_provider, "
                    "model_config IN SHARE ROW EXCLUSIVE MODE"))
    db.expire_all()
    plan = inventory(db)
    pending = [row for row in plan["records"] if row["id"] in selected]
    if not pending:
        return 0
    if fingerprint != plan["fingerprint"] or len(pending) != len(selected):
        raise ValueError("configuration changed, review a fresh inventory")
    for item in pending:
        kind, key = item["kind"], item["id"]
        details = {"previous_limit": item["value"], "review": fingerprint}
        if kind == "colleague_revision":
            old = db.get(ColleagueRevision, key)
            if active_revision(db, old.colleague_id).id != old.id:
                raise ValueError("revision changed")
            new = ColleagueRevision(
                colleague_id=old.colleague_id, revision_number=old.revision_number + 1,
                persona_text=old.persona_text, model_config_id=old.model_config_id,
                temperature=old.temperature, max_tokens=None, created_by=old.created_by,
            )
            db.add(new)
            db.flush()
            details["replacement"] = str(new.id)
        else:
            model = ModelProvider if kind == "model_provider" else ModelConfig
            db.get(model, key).max_output_tokens = None
        record_audit(db, action="output_limit.upgrade", result="allow",
                     target_type=kind, target_id=key, details=details)
    return len(pending)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", metavar="FINGERPRINT")
    parser.add_argument("--clear", action="append", default=[], metavar="REVIEWED_ID")
    args = parser.parse_args()
    if bool(args.apply) != bool(args.clear):
        parser.error("--apply and --clear must be supplied together")
    with Session(create_engine(os.environ["DATABASE_URL"])) as db, db.begin():
        if args.apply:
            changed = apply_review(db, args.apply, set(args.clear))
        else:
            db.execute(text("SET TRANSACTION READ ONLY"))
            changed = 0
        result = dict(changed=changed, **inventory(db))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
