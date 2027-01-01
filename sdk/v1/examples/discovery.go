package main

import (
	"context"
	"net/http"
	"os"
	"time"

	sdk "github.com/GIT_USER_ID/GIT_REPO_ID"
)

func main() {
	cfg := sdk.NewConfiguration()
	cfg.Servers = sdk.ServerConfigurations{{URL: os.Getenv("SDK_ORIGIN")}}
	cfg.HTTPClient = &http.Client{Timeout: 5 * time.Second}
	api := sdk.NewAPIClient(cfg).ContractsAPI
	ctx := context.WithValue(context.Background(), sdk.ContextAccessToken, os.Getenv("SDK_KEY"))
	get := func(tenant string) (*sdk.GrantContract, *http.Response, error) {
		return api.GetGrantContract(ctx, os.Getenv("SDK_ID")).XTenantId(tenant).Execute()
	}
	tenant := os.Getenv("SDK_TENANT")
	contract, res, err := get(tenant)
	if err != nil || res == nil || res.StatusCode != 200 || contract == nil ||
		contract.ApiVersion != "1.0.0" || contract.ContractFingerprint != os.Getenv("SDK_FINGERPRINT") ||
		contract.OpenApiSchemaSha256 != os.Getenv("SDK_DIGEST") {
		panic("Go discovery contract failed")
	}
	_, denied, err := get(tenant + "-other")
	if err == nil || denied == nil || denied.StatusCode != 401 {
		panic("Go tenant denial failed")
	}
}
