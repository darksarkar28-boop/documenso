import org.openapitools.client.ApiClient;
import org.openapitools.client.ApiException;
import org.openapitools.client.api.ContractsApi;
import org.openapitools.client.auth.HttpBearerAuth;

public final class Discovery {
    public static void main(String[] args) throws ApiException {
        var client = new ApiClient().setBasePath(System.getenv("SDK_ORIGIN"));
        ((HttpBearerAuth) client.getAuthentication("sdkKey")).setBearerToken(System.getenv("SDK_KEY"));
        var api = new ContractsApi(client);
        var tenant = System.getenv("SDK_TENANT");
        var id = System.getenv("SDK_ID");
        var result = api.getGrantContract(id, tenant);
        if (!"1.0.0".equals(result.getApiVersion().getValue())
                || !System.getenv("SDK_DIGEST").equals(result.getOpenApiSchemaSha256())
                || !System.getenv("SDK_FINGERPRINT").equals(result.getContractFingerprint())) {
            throw new IllegalStateException("Java discovery contract failed");
        }
        try {
            api.getGrantContract(id, tenant + "-other");
            throw new IllegalStateException("Java accepted an unrelated tenant");
        } catch (ApiException denied) {
            if (denied.getCode() != 401) {
                throw new IllegalStateException("Unexpected Java denial status");
            }
        }
    }
}
