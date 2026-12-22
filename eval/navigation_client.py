"""Use the real Python transport against the isolated eval Manager."""
import json
import sys
from mybrowser_sdk import ManagerClient, ManagerError

client = ManagerClient(external_task_id="case-001-python")
results = []
for url in sys.argv[2:]:
    try:
        client.navigate(sys.argv[1], url)
    except ManagerError as exc:
        results.append(dict(status=exc.status, body=json.loads(exc.body)))
    else:
        results.append(dict(status=200))
print(json.dumps(results))
