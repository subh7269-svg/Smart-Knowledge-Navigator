from webapp import app, _get_run_settings, _load_api_key


if __name__ == "__main__":
    _load_api_key()
    app.run(**_get_run_settings())
