"""Read-only aggregate checks for a database at revision 0030 or later."""
import json
import os

from sqlalchemy import create_engine, inspect, text


def report(conn):
    def has(table, key):
        return key in {col["name"] for col in inspect(conn).get_columns(table)}
    queries = {
        "secretaries": "select count(*) from colleague where role='system_secretary'",
        "inactive_secretaries": "select count(*) from colleague where role='system_secretary' and status<>'active'",
        "unlinked_colleagues": "select count(*) from colleague where participant_id is null",
        "unlinked_ai": """select count(*) from participant p left join colleague c on c.participant_id=p.id
                          where p.kind='ai' and c.id is null""",
        "mention_conflicts": """select count(*) from participant p join colleague c on p.handle=c.handle
                                where p.id is distinct from c.participant_id""",
        "duplicate_names": """select count(*) from (select lower(name) from colleague
                              group by lower(name) having count(*)>1) names""",
        "active_projects_without_lead": "select count(*) from project where status='active'" +
            (" and lead_id is null" if has("project","lead_id") else ""),
        "unversioned_lead_tokens": "select count(*) from api_token where lead_participant_id is not null" +
            (" and lead_version is null" if has("api_token","lead_version") else ""),
        "narrow_consents": "select count(*) from chat_plan where consent_at is not null" +
            (" and not shared_consent" if has("chat_plan","shared_consent") else ""),
        "provider_1024": "select count(*) from model_provider where max_output_tokens=1024",
        "revision_1024": "select count(*) from colleague_revision where max_tokens=1024",
    }
    return {key:conn.scalar(text(sql)) for key,sql in queries.items()}


if __name__ == "__main__":
    with create_engine(os.environ["DATABASE_URL"]).connect() as connection:
        connection.execute(text("SET TRANSACTION READ ONLY"))
        print(json.dumps(report(connection),sort_keys=True))
