use plc_db_core::{DbError, DbResult, SslConfig, SslMode};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme,
};
use std::sync::Arc;

#[derive(Debug)]
struct NoCertificateVerification;

impl ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::aws_lc_rs::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// "Verify CA": the certificate must chain to a trusted CA, but may be issued for
/// another host name (servers reached by IP address or through a tunnel).
#[derive(Debug)]
struct IgnoreHostName(Arc<WebPkiServerVerifier>);

impl ServerCertVerifier for IgnoreHostName {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        // The name is checked last, after the chain was found valid.
        match self
            .0
            .verify_server_cert(end_entity, intermediates, server_name, ocsp, now)
        {
            Err(rustls::Error::InvalidCertificate(
                CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
            )) => Ok(ServerCertVerified::assertion()),
            other => other,
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }
}

/// A configured path, ignoring blank fields.
pub(crate) fn path_option(path: &Option<String>) -> Option<&str> {
    path.as_deref().map(str::trim).filter(|p| !p.is_empty())
}

fn read_certs(path: &str) -> DbResult<Vec<CertificateDer<'static>>> {
    let fail = |e| DbError::ConnectionFailed(format!("Cannot read certificate file {path}: {e}"));
    let certs = CertificateDer::pem_file_iter(path)
        .map_err(fail)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(fail)?;
    if certs.is_empty() {
        return Err(DbError::ConnectionFailed(format!(
            "No PEM certificate found in {path}"
        )));
    }
    Ok(certs)
}

/// Builds a pure-Rust `rustls::ClientConfig`. Trusts the configured CA file, or the
/// OS root certificates when there is none.
pub fn build_rustls_config(ssl: &SslConfig) -> DbResult<ClientConfig> {
    let mut roots = RootCertStore::empty();
    if let Some(path) = path_option(&ssl.ca_cert_path) {
        for cert in read_certs(path)? {
            roots.add(cert).map_err(map_tls_err)?;
        }
    } else {
        for cert in rustls_native_certs::load_native_certs().certs {
            let _ = roots.add(cert);
        }
    }

    let roots = Arc::new(roots);
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let builder = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .map_err(map_tls_err)?
        .with_root_certificates(Arc::clone(&roots));
    let mut config = match (
        path_option(&ssl.client_cert_path),
        path_option(&ssl.client_key_path),
    ) {
        (Some(cert), Some(key)) => {
            let key_der = PrivateKeyDer::from_pem_file(key).map_err(|e| {
                DbError::ConnectionFailed(format!("Cannot read private key file {key}: {e}"))
            })?;
            builder
                .with_client_auth_cert(read_certs(cert)?, key_der)
                .map_err(map_tls_err)?
        }
        (Some(_), None) | (None, Some(_)) => {
            return Err(DbError::InvalidConfig(
                "Both client_cert_path and client_key_path are required for mTLS".into(),
            ));
        }
        (None, None) => builder.with_no_client_auth(),
    };

    if ssl.accept_invalid_certs {
        config
            .dangerous()
            .set_certificate_verifier(Arc::new(NoCertificateVerification));
    } else if ssl.mode == SslMode::VerifyCa {
        let verifier = WebPkiServerVerifier::builder_with_provider(roots, provider)
            .build()
            .map_err(map_tls_err)?;
        config
            .dangerous()
            .set_certificate_verifier(Arc::new(IgnoreHostName(verifier)));
    }

    Ok(config)
}

#[allow(dead_code)]
pub fn ensure_crypto_provider() -> DbResult<()> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    Ok(())
}

#[allow(dead_code)]
pub fn map_tls_err(err: impl std::fmt::Display) -> DbError {
    DbError::ConnectionFailed(format!("TLS error: {err}"))
}
