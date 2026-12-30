import os

from openapi_client import ApiClient, Configuration
from openapi_client.api.contracts_api import ContractsApi
from openapi_client.exceptions import ApiException


config = Configuration(host=os.environ["SDK_ORIGIN"], access_token=os.environ["SDK_KEY"])
tenant = os.environ["SDK_TENANT"]
grant = os.environ["SDK_ID"]
with ApiClient(config) as client:
    api = ContractsApi(client)
    result = api.get_grant_contract(grant, tenant, _request_timeout=5)
    if (
        result.api_version != "1.0.0"
        or result.contract_fingerprint != os.environ["SDK_FINGERPRINT"]
        or result.open_api_schema_sha256 != os.environ["SDK_DIGEST"]
    ):
        raise ValueError("Python discovery contract failed")
    try:
        api.get_grant_contract(grant, tenant + "-other", _request_timeout=5)
    except ApiException as denied:
        if denied.status != 401:
            raise ValueError("Unexpected Python denial status") from None
    else:
        raise ValueError("Python accepted an unrelated tenant")
